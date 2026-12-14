# securityFirewallAgent

The firewall inspects workflow input before RoboTeam hands it to a robot. It runs technical checks first and uses local classifiers to flag potentially disallowed or uncertain content for human review. RoboTeam owns execution. ScriptaHub owns its quarantine, admission decisions, and task creation.

## ScriptaHub submissions

1. The browser validates the form, checks file extensions and header bytes, and catches unsupported control characters. ScriptaHub repeats these checks on the server. Manuscripts use PDF or DOCX, and uploaded covers use PNG, JPEG, or WebP. This first check gives the user immediate feedback.
2. ScriptaHub keeps the form and uploads in private quarantine before creating the contribution or an eligible task. An identical request already known to ScriptaHub returns the original request's current state and a duplicate notice. If a duplicate is discovered during admission, ScriptaHub cleans up its payload and keeps a small receipt that points to the original.
3. At the start of **Add books** or **Edit book**, the managed RoboTeam phase calls ScriptaHub's `workflow_intake_admit` tool. ScriptaHub exposes the selected request in a dedicated input volume. It uses hard links to the existing attachments and writes a small manifest containing the relevant form fields, file types, sizes, and SHA-256 hashes. The MCP request to the firewall carries the submission ID and the manifest digest. The firewall reads the attachments directly from the volume.
4. The firewall enqueues a scan for that ID and digest, or returns the state of the existing scan. Each new job starts as `pending`. Two submissions can be scanned concurrently, in a queue separate from RoboTeam objective scans. Each sandbox verifies the manifest and attachment hashes before processing. A later call with the same ID and digest reads the existing job. There is no fixed time deadline for the scan.
5. The managed phase continues through the remaining submissions while individual scans are pending. Ready books can enter the current batch. The next scheduled or manual run can pick up verdicts that arrive after this phase advances. If all scan slots are in use, new scans remain queued.
6. ScriptaHub admits a passing contribution, applies its existing permission and credit rules, and creates a task where the contribution type calls for one. It leaves an uncertain editorial case in the admin review queue. The admin can read the flagged text as plain text, or inspect a prepared preview of a flagged attachment, and approve or reject the request. A rejection includes a reason for the requester. ScriptaHub removes the temporary scan input once it records the decision.

## Other RoboTeam workflows

For a run started with an objective supplied by a user, RoboTeam saves the text in its private intake directory. The run record stores a reference to it. RoboTeam adds the managed `securityFirewall` phase before the first robot. That phase sends the text to the internal firewall tool under a stable scan ID and reads the state until a verdict is ready. A passing result releases the original objective to the robot. An uncertain result pauses the run for an admin decision.

A workflow or sub-workflow that receives submissions from another service can declare `securityFirewallInput.agent` and `securityFirewallInput.queue`. RoboTeam calls the declared agent's `workflow_intake_admit` operation. The provider owns its quarantine and determines which requests can enter its queue. The direct file volume in this agent is currently dedicated to ScriptaHub. An authenticated ScriptaHub service identity is required to request those file scans.

The managed phase is enabled by default for runs with these inputs. Disabling it for a workflow requires an administrator and explicit confirmation. Its scope is the initial workflow input. Live messages, free-text replies supplied after execution starts, and generated outputs are outside this phase.

## Checks and outcomes

The [technical inspection](lib/inspect.mjs) validates the file format and scans all attached files with one ClamAV invocation. It checks PDF structure and active content, and inspects DOCX archives for risks such as macros, embedded objects, and encryption. An attachment that requires a password must be resubmitted without one. Text fields are checked for unsupported control characters and local editorial indicators. [Technical checks](lib/check-files.mjs) · [DOCX inspection](lib/office-document.mjs)

The [editorial classification](lib/classify-intake.mjs) uses multilingual MiniLM for text and CLIP for images. PDF pages can supply extracted text and rendered page images. DOCX supplies extracted text and embedded images, and uploaded covers are inspected directly. Classifiers flag possible issues, such as explicit imagery or graphic violence. A flag can include a field and text range, or an attachment index and page number. Image and text models are loaded from the image and inference runs on the CPU. [Classifier implementation](lib/local-classifier.mjs)

MiniLM evaluates overlapping text windows of up to 800 UTF-16 code units, advancing by 600. Each category is assessed independently. Below 0.35 the text score alone does not trigger review. From 0.35 up to 0.55 (exclusive), review requires entailment to exceed both neutral and contradiction strictly. This finding carries an uncertainty marker. At 0.55 or above, review is mandatory. The first matching window reports the highest qualifying category. Technical checks, phrase matching and image classification remain independent. These are application thresholds, and the score is not a calibrated probability of a policy violation. The matching window identifies the text assessed as a whole. It cannot identify a particular word as the cause.

For DOCX the offsets refer to extracted text, and for PDF they refer to text on the indicated page. The private scan result carries the matching window until the application removes the scan input. ScriptaHub presents it as plain text in the administrator review queue and omits the excerpt from notifications, flow reports and rejection receipts.

| Result | What happens |
| --- | --- |
| `pending` | The scan is queued or running. An unfinished ScriptaHub request stays in quarantine while other requests can advance. |
| `passed` | The caller may proceed with its normal admission rules. |
| `review` | The caller routes an editorial uncertainty to an administrator. ScriptaHub treats technical findings such as incomplete inspection as grounds to refuse the submission and ask for a usable copy. |
| `rejected` | The requester receives a reason and the input cannot enter normal processing. |
| `unavailable` | A technical failure prevented a verdict. ScriptaHub keeps the request in quarantine for another attempt. RoboTeam pauses an objective-driven run while verification is unavailable. |

## Isolation and data access

Ploinky starts the firewall in `isolated` mode. Its default profile mounts the code read-only and disables Ploinky's LLM runtime integration. The agent's dispatcher has a read-only mount of the **dedicated** ScriptaHub scan-input volume. It has no mount of the ScriptaHub database or its general inbox. For each scan, Bubblewrap creates a separate sandbox, mounts only that request's directory as `/intake` read-only, and supplies a temporary scratch directory. The model and parser processes have no workspace mount, application credentials, or network access inside the sandbox. The Ploinky AgentServer communicates with the other local agents through authenticated MCP.

The scan returns verdicts, finding codes, and positions. Raw tool output stays inside the firewall. The runtime configures Transformers.js to load models from disk and disables remote model downloads. Soul Gateway and the robot's selected LLM are outside this path. [Agent manifest](manifest.json) · [Tool contract](mcp-config.json) · [Sandbox mounts](lib/sandbox.mjs)

## Dependencies and image updates

| Dependency | Where and why it is used |
| --- | --- |
| Ploinky AgentServer and Node.js | Local image base. They expose the authenticated MCP tool and run the JavaScript worker. |
| Bubblewrap | Runtime. It isolates the scanner's processes, file mounts, and network per request. |
| `flock` | Runtime. It prevents concurrent workers and cleanup from modifying the same scan session. |
| ClamAV and `libclamav` | Runtime. `clamscan` checks the whole attachment set against the installed definitions. |
| FreshClam | Build stage. It downloads the antivirus definitions. Only the definitions and the files required by `clamscan` are carried into the runtime image. |
| QPDF | Runtime. It checks encryption and PDF structure and exposes PDF objects for active-content checks. |
| `pdfjs-dist` (PDF.js) | Runtime JavaScript. It extracts PDF text and supplies page rendering for editorial inspection. |
| `@napi-rs/canvas` | Runtime Node package. It provides the canvas used to rasterize PDF pages for image classification. |
| `yauzl` | Runtime JavaScript. It reads the DOCX ZIP archive and exposes entry names, sizes, and encryption flags to the firewall. |
| `saxes` | Runtime JavaScript. It parses the XML inside the archive and lets the firewall extract text for MiniLM. |
| `@huggingface/transformers` with ONNX Runtime | Runtime Node package and its inference backend. They load and execute the bundled quantized models locally on the CPU. |
| MiniLM and CLIP | Model data bundled in the image. MiniLM classifies multilingual text against editorial categories. CLIP compares images with ordinary and flagged categories. |

The image build needs access to Debian packages, npm, the pinned model files, and ClamAV definitions. The deployed scanner uses those bundled files and does its work inside the Box. The firewall runtime uses PDF.js and the JavaScript DOCX inspector in place of Poppler's `pdftotext`, Antiword, and the Python DOCX inspector.

The [Dockerfile](Dockerfile) defines the OS packages and the signature stage. The [npm manifest](package.json) and [lockfile](package-lock.json) pin the JavaScript dependencies. The [model manifest](lib/classifier-models.json) pins the model revisions and files. Rebuild the signature stage and redeploy the image to refresh the antivirus definitions. Model and dependency updates are applied through an updated image.

### Why DOCX uses two libraries

A DOCX file is a ZIP archive containing XML and assets. The two libraries handle different layers of that format.

- **`yauzl` reads the archive layer.** The firewall uses entry names and metadata to look for encrypted entries, macro files, ActiveX controls, and embedded objects. It reads XML and images directly from ZIP entry streams inside the sandbox, without unpacking the archive into the workspace.
- **`saxes` reads the XML layer.** The firewall uses its namespace-aware parser to extract text from the document, headers, footers, and notes for MiniLM. The parser reports malformed XML, and the firewall rejects document type declarations during extraction.

A DOCX renderer or converter would still need ZIP and XML parsing. The firewall keeps these two focused dependencies so it can inspect the archive and extract the text without bringing a document renderer into the scan path. [DOCX inspector](lib/office-document.mjs)

## Local activation

Build the image as `docker.io/assistos/security-firewall-agent:runtime` in the workspace Box image store. RoboTeam and ScriptaHub declare the firewall as a dependency, and Ploinky starts the regular AgentServer and the background scan worker. Use `ploinky restart securityFirewallAgent` from the workspace to activate a rebuilt local image for an already enabled firewall. The `default` profile supplies the isolation settings inherited by `dev`, `qa`, and `prod`.
