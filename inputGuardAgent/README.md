# Input Guard

Input Guard inspects workflow input before RoboTeam hands it to a robot. It runs technical checks first and uses local classifiers to flag potentially disallowed or uncertain content for human review. RoboTeam owns execution. ScriptaHub owns its quarantine, admission decisions, and task creation.

## ScriptaHub submissions

1. The browser validates the form, checks file extensions and header bytes, and catches unsupported control characters. ScriptaHub repeats these checks on the server. Manuscripts use PDF or DOCX, and uploaded covers use PNG, JPEG, or WebP. This first check gives the user immediate feedback.
2. ScriptaHub keeps the form and uploads in private quarantine before creating the contribution or an eligible task. An identical request already known to ScriptaHub returns the original request's current state and a duplicate notice. If a duplicate is discovered during admission, ScriptaHub cleans up its payload and keeps a small receipt that points to the original.
3. At the start of **Add books** or **Edit book**, the managed RoboTeam phase calls ScriptaHub's `workflow_intake_admit` tool. ScriptaHub exposes the selected request in a dedicated input volume. It uses hard links to the existing attachments and writes a small manifest containing the relevant form fields, file types, sizes, and SHA-256 hashes. The MCP request to Input Guard carries the submission ID and the manifest digest. Input Guard reads the attachments directly from the volume.
4. Input Guard enqueues a scan for that ID and digest, or returns the state of the existing scan. Each new job starts as `pending`. Two submissions can be scanned concurrently, in a queue separate from RoboTeam objective scans. The worker prepares a verified private copy. Technical inspection and classification each verify the manifest and attachment hashes. A later call with the same ID and digest reads the existing job. Each mandatory inspection process has a 30-minute deadline.
5. The managed phase continues through the remaining submissions while individual scans are pending. Ready books can enter the current batch. The next scheduled or manual run can pick up verdicts that arrive after this phase advances. If all scan slots are in use, new scans remain queued.
6. ScriptaHub admits a passing contribution, applies its existing permission and credit rules, and creates a task where the contribution type calls for one. It leaves an uncertain editorial case in the admin review queue. The admin can read the flagged text as plain text, or inspect a prepared preview of a flagged attachment, and approve or reject the request. A rejection includes a reason for the requester. ScriptaHub removes the temporary scan input once it records the decision.

## Other RoboTeam workflows

For a run started with an objective supplied by a user, RoboTeam saves the text in its private intake directory. The run record stores a reference to it. RoboTeam adds the managed `Input Guard` phase before the first robot. That phase sends the text to the internal Input Guard tool under a stable scan ID and reads the state until a verdict is ready. A passing result releases the original objective to the robot. An uncertain result pauses the run for an admin decision.

A workflow or sub-workflow that receives submissions from another service can declare `inputGuardInput.agent` and `inputGuardInput.queue`. RoboTeam calls the declared agent's `workflow_intake_admit` operation. The provider owns its quarantine and determines which requests can enter its queue. The direct file volume in this agent is currently dedicated to ScriptaHub. An authenticated ScriptaHub service identity is required to request those file scans.

The managed phase is enabled by default for runs with these inputs. Disabling it for a workflow requires an administrator and explicit confirmation. Its scope is the initial workflow input. Live messages, free-text replies supplied after execution starts, and generated outputs are outside this phase.

## Checks and outcomes

The [technical inspection](lib/inspect.mjs) validates the file format and scans all attached files with one ClamAV invocation. It checks PDF structure and active content, and inspects DOCX archives for risks such as macros, embedded objects, and encryption. An attachment that requires a password must be resubmitted without one. A PDF whose object listing exceeds 8 MiB is reported as an incomplete inspection (`inspection-incomplete`, detail `pdf-structure-limit`). It never passes. Text fields are checked for unsupported control characters and local editorial indicators. [Technical checks](lib/check-files.mjs) · [DOCX inspection](lib/office-document.mjs)

The [editorial classification](lib/classify-intake.mjs) uses multilingual MiniLM for text and CLIP for images. PDF pages can supply extracted text and rendered page images. DOCX supplies extracted text and embedded images, and uploaded covers are inspected directly. Classifiers flag possible issues, such as explicit imagery or graphic violence. A flag can include a field and text range, or an attachment index and page number. Image and text models are loaded from the image and inference runs on the CPU. [Classifier implementation](lib/local-classifier.mjs)

MiniLM evaluates overlapping text windows of up to 800 UTF-16 code units, advancing by 600. Each category is assessed independently. Below 0.35 the text score alone does not trigger review. From 0.35 up to 0.55 (exclusive), review requires entailment to exceed both neutral and contradiction strictly. This finding carries an uncertainty marker. At 0.55 or above, review is mandatory. The first matching window reports the highest qualifying category. Technical checks, phrase matching and image classification remain independent. These are application thresholds, and the score is not a calibrated probability of a policy violation. The matching window identifies the text assessed as a whole. It cannot identify a particular word as the cause.

For DOCX the offsets refer to extracted text, and for PDF they refer to text on the indicated page. The private scan result carries the matching window until the application removes the scan input. ScriptaHub presents it as plain text in the administrator review queue and omits the excerpt from notifications, flow reports and rejection receipts.

| Result | What happens |
| --- | --- |
| `pending` | The scan is queued or running. An unfinished ScriptaHub request stays in quarantine while other requests can advance. |
| `passed` | The caller may proceed with its normal admission rules. |
| `review` | The caller routes an editorial uncertainty to an administrator. ScriptaHub treats technical findings such as incomplete inspection as grounds to refuse the submission and ask for a usable copy. |
| `rejected` | The requester receives a reason and the input cannot enter normal processing. |
| `unavailable` | A technical failure prevented a verdict. ScriptaHub keeps the request in quarantine. RoboTeam pauses an objective-driven run while verification is unavailable. |

### Scan retries and review

The worker records each attempt before invoking the inspector. An unavailable scan gets up to three attempts per job. After the first two failures it waits 30 seconds and two minutes respectively. Polling during the wait returns `pending` without using another slot. A completed third failure stays `unavailable`. If the worker was interrupted during its last attempt, the reader checks the job lock before reporting failure. A running scan retains ownership.

Polling never resets an exhausted job. ScriptaHub keeps the submission in quarantine. The internal `retry` action gives an exhausted submission a new set of three attempts. Only the authenticated ScriptaHub service can request it.

| Request | Fields |
| --- | --- |
| Version 1 | `action: "retry"`, `id`, `digest` |
| Version 2 | `action: "retry"`, `contractVersion: 2`, `id`, `identity` |

It answers `ok: true` when it cleared an exhausted job or when no such job exists. It changes nothing and answers `ok: false` when the job is pending, has a verdict, has an unreadable record or is locked. A version 2 identity must match the stored job and the configured policy. An invalid request gets an answer without `ok`. The job is exhausted once its third attempt has failed, or was interrupted and its waiting time has passed. The attempt record is removed last, so an interrupted reset leaves the job exhausted and can be repeated.

RoboTeam does not use `retry`. When a person or a Cron job resumes a paused run, it discards the exhausted objective scan and prepares a new one. Each resume starts at most one new set of attempts.

Idle objective cleanup runs after 30 minutes. Jobs with an unfinished or exhausted attempt record retain that history until a verified cleanup. RoboTeam retains its private original for a later verification. A discard that cannot obtain the job lock returns `ok: false`. To terminate older v2 objectives without a saved scan identity, the direct RoboTeam service can instead supply the original objective SHA-256 and ID. The scanner verifies the owner, input and stored policy of each matching job, including any earlier version 1 reservation for the same objective, then records a 30-minute block on delayed requests for that ID. A full table of 4,096 live withdrawal records defers another such cleanup. Ordinary versioned discard still permits reassessment.

ScriptaHub and RoboTeam keep input on hold when a scan result is malformed or incompatible. Only a recognized refusal can reject input. Both approval and rejection require the current review ID. An older RoboTeam review needs an administrator to select **Recheck input and resume**.

### Versioned scans

Version 1 remains the default. To opt in to version 2, the operator supplies the same `INPUT_GUARD_ANALYSIS_ID` on the scanner and the participating consumers. This is a lowercase SHA-256 identifier for the mandatory analysis release. Derive it from a trusted release inventory of the actual inspector, technical tools, antivirus definitions, mandatory rules and models. The runtime compares this configured identity. It does not attest those binaries itself. Changes to optional observation rules do not change the required release.

The internal `describe` action returns the configured observation policy. Translation and library feedback follow ScriptaHub’s `add-books` queue and brief field roles in both versions. Both consumers check it against their required version, then bind the input digest, owner, workflow, ordered field and attachment roles, original indexes and result. A mismatch retains the input. During a coordinated change, stop admission, drain current decisions, change the pins and reassess stale reviews. Keep both versions readable until older work has finished. The Microsoft Word, PDF, image and editorial decisions remain in force in either version.

New jobs reserve capacity under a directory lock. Each queue root permits 64 jobs and 4 GiB of reservations, with 16 jobs and 1 GiB per owner. The objective reservation is 8 MiB and the submission reservation is 120 MiB. Legacy submissions share a service identity. The byte limit allows eight outstanding submissions for that identity. When a new request reaches capacity, the scanner reclaims verified terminal jobs and exhausted jobs whose producer inputs have been removed, then counts reservations again under the same queue lock. Periodic cleanup applies the same rule. Busy, malformed and unfinished jobs keep their reservations. An exhausted scan stays charged while its input exists. ScriptaHub removes that input when an administrator rejects the held submission. These are conservative accounting limits. External ScriptaHub upload storage has separate limits. Up to four private snapshot slots each admit at most 112 MiB of manifest and attachment bytes. A slot is cleaned after use and reclaimed under lock after a restart.

### Prompt injection observations

[Document signals](lib/document-signals.mjs) and the [offline observer](lib/intake-coverage.mjs) check controlled English and Romanian fixtures for instructions directed at an automated reader. The tests cover quoted examples, hidden Word runs, original UTF-16 offsets and text on the last page of a PDF. Reports contain counts and up to 24 locations, with up to three locations per reason per document or field. They omit manuscript text. Limits and unreadable inputs are reflected in coverage.

The observer also checks PDF text rendering modes 3 and 7 for text that is not painted. It examines an extra text boundary when a hidden run touches a visible word and retains the original page offsets. It maps only unambiguous text and records partial structural coverage. A repeated passage, unusual font mapping or page over the graphics-operation limit can prevent that mapping. A non-painting run alone can be a legitimate OCR or accessibility layer.

Run the fixture tests from this directory after installing the locked dependencies with `npm ci --ignore-scripts`.

```sh
node --test tests/document-signals.test.mjs tests/intake-coverage.test.mjs
```

Set `INPUT_GUARD_OBSERVE_TEXT=1` on the scanner to enable the optional pass. By default it is off. After publishing the core result, the worker can inspect verified text fields or complete sets of PDF and DOCX inputs totaling at most 8 MiB. It sends a private copy through stdin to a separate networkless Bubblewrap process within the existing scan slot. Unsupported files or over-budget inputs are skipped. A technical refusal prevents observation. A partial text extraction or the ten-second observation timeout counts as unavailable. Failure never changes admission or triggers a review. Observations describe text only. Image text, inherited Word styles, annotations and full visibility remain outside this coverage.

A private `observation.json` lasts at most as long as the job. Bounded aggregate counts in `/root/input-guard-observation/counts.json` contain no titles, excerpts, file names or submission IDs. They are best effort. A worker interruption or storage failure can lose a count. The admission decision is available before these counts are written.

Run `node scripts/evaluate-observations.mjs --sample` for the synthetic report, or supply a local JSON file containing labelled observations and optional matched workload runs. The evaluator counts skipped positives as misses. Set `operationalHold` only for an additional hold compared with the matched run with observation off. The offline analysis can examine up to 100 matches per input. The private runtime report retains the smaller location sample described above. The sample cannot authorize enforcement.

Use only trusted fixtures for the offline experiment. A complete text pass covers the selected text parts. It cannot establish full visibility, image, metadata or converted-document coverage. The pattern vocabulary and handling of quotations are limited. Keep review rules off until the protected execution path, operational limits and detection quality have been verified.

## Isolation and data access

Ploinky starts Input Guard in `isolated` mode. Its default profile mounts the code read-only and disables Ploinky's LLM runtime integration. The agent's dispatcher has a read-only mount of the **dedicated** ScriptaHub scan-input volume. It has no mount of the ScriptaHub database or its general inbox. For each scan, Bubblewrap creates a separate sandbox, mounts only that request's directory as `/intake` read-only, and supplies a temporary scratch directory. The model and parser processes have no workspace mount, application credentials, or network access inside the sandbox. The Ploinky AgentServer communicates with the other local agents through authenticated MCP.

The scan returns verdicts, finding codes, and positions. Raw tool output stays inside Input Guard. The runtime configures Transformers.js to load models from disk and disables remote model downloads. Soul Gateway and the robot's selected LLM are outside this path. [Agent manifest](manifest.json) · [Tool contract](mcp-config.json) · [Sandbox mounts](lib/sandbox.mjs)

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
| `yauzl` | Runtime JavaScript. It reads the DOCX ZIP archive and exposes entry names, sizes, and encryption flags to Input Guard. |
| `saxes` | Runtime JavaScript. It parses the XML inside the archive and lets Input Guard extract text for MiniLM. |
| `@huggingface/transformers` with ONNX Runtime | Runtime Node package and its inference backend. They load and execute the bundled quantized models locally on the CPU. |
| MiniLM and CLIP | Model data bundled in the image. MiniLM classifies multilingual text against editorial categories. CLIP compares images with ordinary and flagged categories. |

The image build needs access to Debian packages, npm, the pinned model files, and ClamAV definitions. The deployed scanner uses those bundled files and does its work inside the Box. The Input Guard runtime uses PDF.js and the JavaScript DOCX inspector in place of Poppler's `pdftotext`, Antiword, and the Python DOCX inspector.

The [Dockerfile](Dockerfile) defines the OS packages and the signature stage. The [npm manifest](package.json) and [lockfile](package-lock.json) pin the JavaScript dependencies. The [model manifest](lib/classifier-models.json) pins the model revisions and files. Rebuild the signature stage and redeploy the image to refresh the antivirus definitions. Model and dependency updates are applied through an updated image.

The tools in `tools/` run from the checkout, but the scanner in `lib/`, its npm packages and its models run from the image. A change to `lib/`, `package.json`, `package-lock.json` or `scripts/install-models.mjs` therefore takes effect only with a new image. The QA deployments refuse an image that was built from other versions of these files; see [Deploy Explorer QA](../docs/deploy-explorer-qa.md).

Everywhere else the worker compares `lib/` and the two package files with the copies in `/opt/input-guard` when it starts. If they differ, the agent log has one line that says the image is older or newer than its source and names up to ten files. Scanning continues with the scanner in the image. Publish or pull a matching image, or update the checkout, and restart the agent. `ploinky restart` alone does not fetch a newer `runtime` image, because Ploinky pulls an image only when its tag is missing locally. The check does not cover `scripts/install-models.mjs`, which the image does not keep. [Comparison](tools/image-source.mjs)

### Why DOCX uses two libraries

A DOCX file is a ZIP archive containing XML and assets. The two libraries handle different layers of that format.

- **`yauzl` reads the archive layer.** Input Guard uses entry names and metadata to look for encrypted entries, macro files, ActiveX controls, and embedded objects. It reads XML and images directly from ZIP entry streams inside the sandbox, without unpacking the archive into the workspace.
- **`saxes` reads the XML layer.** Input Guard uses its namespace-aware parser to extract text from the document, headers, footers, and notes for MiniLM. The parser reports malformed XML, and Input Guard rejects document type declarations during extraction.

A DOCX renderer or converter would still need ZIP and XML parsing. Input Guard keeps these two focused dependencies so it can inspect the archive and extract the text without bringing a document renderer into the scan path. [DOCX inspector](lib/office-document.mjs)

A DOCX is accepted only when its relationships and content types name `word/document.xml` as the single main part. Input Guard reads the text of every XML part, including properties, custom XML, field instructions, deleted text and list labels, and classifies images wherever they are stored. Imported or external content, nesting beyond 256 levels and more than 64 MiB of decompressed XML go to review. Text drawn by a font with altered glyphs is not detected.

## Upgrading an existing workspace

Deploy `inputGuardAgent`, RoboTeam and ScriptaHub together after the [image publisher](https://github.com/AssistOS-AI/container-image-builds/blob/main/.github/workflows/publish-input-guard-agent-image.yml) has verified and promoted the new image. Pause admission and let active scans finish before switching. The agent exposes `inputGuard_inspect_input` and reads the dedicated `.data/scriptahubAgent/input-guard-input` volume. Preserve the existing quarantine and review records. RoboTeam restores saved review IDs, phase counters and per-workflow settings.

Set `INPUT_GUARD_ANALYSIS_ID` consistently across all three agents when using version 2. They accept the previous setting during the transition. Conflicting pins prevent verification. Use `INPUT_GUARD_OBSERVE_TEXT` on the scanner to opt into observations.

## Local activation

Build the image as `docker.io/assistos/input-guard-agent:runtime` in the workspace Box image store. RoboTeam and ScriptaHub declare Input Guard as a dependency, and Ploinky starts the regular AgentServer and the background scan worker. Use `ploinky restart inputGuardAgent` from the workspace to activate a rebuilt local image for an already enabled Input Guard. The `default` profile supplies the isolation settings inherited by `dev`, `qa`, and `prod`.
