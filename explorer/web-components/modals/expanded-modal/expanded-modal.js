import { resolveExpandedPanelUrl, clearPluginPanelLocation } from '../../../shared/ui/plugin-panel-navigation.js';
import { ensureMarketplaceAgentRunning } from "../../../services/infrastructure/marketplaceAgentRuntime.js";
import assistosSDK from "../../../services/assistosSDK.js";
import { waitForComponentReady } from "../../../shared/ui/component-readiness.js";
import { relayBreadcrumbFieldEvent, relayBreadcrumbSelectEvent, syncBreadcrumbSelects, hasFocusedBreadcrumbField } from "./breadcrumbFields.js";
import {
    probeAgentRuntimeMcp,
    probeAgentRuntimeRouteStability,
    probeAgentRuntimeTargetAndMcp,
    probeAgentRuntimeTarget
} from "../../../shared/ui/agent-runtime-loader/agent-runtime-wait-route.js";
import { waitForAgentRuntimeAvailability, readMarketplaceAgent } from "../../../shared/ui/agent-runtime-loader/agent-runtime-loader.js";

const RETRY_DELAY_MS = 2000;
const MAX_RETRIES = 90;
const MIN_WIDTH = 720;
const MIN_HEIGHT = 480;
const DEFAULT_ALLOW = "camera; microphone; display-capture; autoplay; fullscreen; clipboard-write";
const DEFAULT_LOADING_SELECTOR = '[data-app-loading="true"]';
const AGENT_REF_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
// A same-origin page in the frame may define this to be asked before the panel closes or is replaced.
const FRAME_CLOSE_GUARD = "__beforeExpandedModalClose";

function parsePropsAttribute(rawValue) {
    if (!rawValue) return {};
    try {
        const parsed = JSON.parse(rawValue);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

export class ExpandedModal {
    constructor(element, invalidate) {
        this.element = element;
        this.invalidate = invalidate;
        this.dialog = null;
        this.body = null;
        this.stateNode = null;
        this.frame = null;
        this.retryTimer = null;
        this.retryCount = 0;
        this.prevRect = null;
        this.closed = false;
        this.runId = 0;
        this.loadController = new AbortController();
        // Frame documents that offered a close guard, whether the last loaded document did, and the one close
        // preparation that concurrent close and replacement requests share.
        this.guardedDocuments = new WeakSet();
        this.frameGuarded = false;
        this.closePreparation = null;
        this.closing = false;
        this.invalidate();
    }

    beforeRender() {}

    afterRender() {
        this.dialog = this.element.closest("dialog");
        if (this.dialog) {
            this.dialog.dataset.expandedKey = this.attr("key");
            this.dialog.setAttribute("aria-labelledby", "expandedModalTitle");
            this.dialog.addEventListener("keydown", this.handleComponentEscape);
            this.dialog.addEventListener("cancel", this.handleDialogCancel);
        }
        this.body = this.element.querySelector("#expandedModalBody");
        this.stateNode = this.element.querySelector("#expandedModalState");
        this.stateMessage = this.element.querySelector("#expandedModalStateMessage");
        this.stateSpinner = this.stateNode?.querySelector(".expanded-modal-spinner");
        this.fullscreenButton = this.element.querySelector("#expandedModalFullscreen");
        this.titleNode = this.element.querySelector("#expandedModalTitle");
        this.breadcrumbsNode = this.element.querySelector("#expandedModalBreadcrumbs");
        this.breadcrumbsNode?.addEventListener("click", this.handleBreadcrumbClick);
        for (const type of ["input", "change", "focusin", "focusout", "keydown"]) this.breadcrumbsNode?.addEventListener(type, this.handleBreadcrumbFieldEvent);
        this.mode = this.attr("mode") || (this.attr("component") ? "component" : "iframe");
        const reloadButton = this.element.querySelector("#expandedModalReload");
        if (reloadButton) reloadButton.hidden = this.mode !== "iframe";

        this.bindResizeHandles();
        this.bindHeaderDrag();
        this.setState("Loading…", true);
    }

    // Breadcrumb links cloned from the embedded page must navigate that frame,
    // never the host document.
    handleBreadcrumbClick = (event) => {
        const link = event.target?.closest?.("a");
        if (!link || !this.frame || event.defaultPrevented || event.button !== 0
            || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        if (link.hasAttribute("data-return-control") && this.sourceBreadcrumbs) {
            const index = [...this.breadcrumbsNode.querySelectorAll("a")].indexOf(link);
            const original = this.sourceBreadcrumbs.querySelectorAll("a")[index];
            if (original?.hasAttribute("data-return-control")) {
                // Let the embedded page restore its own history entry and view state.
                original.click();
                return;
            }
        }
        // Prefer the source link's resolved href captured while folding; fall back
        // to resolving against the embedded document's base.
        let href = link.getAttribute("data-href") || "";
        if (!href) {
            let base = "";
            try { base = this.frame.contentDocument?.baseURI || this.frame.contentWindow.location.href; }
            catch (_) { base = ""; }
            try { href = base ? new URL(link.getAttribute("href") || "", base).href : ""; }
            catch (_) { href = ""; }
        }
        if (href) this.frame.src = href;
    };

    handleBreadcrumbFieldEvent = (event) => {
        if (relayBreadcrumbSelectEvent(event, this.sourceBreadcrumbs)) return;
        if (!relayBreadcrumbFieldEvent(event, this.sourceBreadcrumbs)) return;
        if (event.type === "focusout") queueMicrotask(() => this.renderBreadcrumbs?.());
    };

    stopHeaderObserver() {
        this.headerObserver?.disconnect();
        this.headerObserver = null;
        this.sourceBreadcrumbs = null;
        this.renderBreadcrumbs = null;
    }

    showModalTitle() {
        this.stopHeaderObserver();
        if (this.breadcrumbsNode) {
            this.breadcrumbsNode.hidden = true;
            this.breadcrumbsNode.replaceChildren();
        }
        if (this.titleNode) this.titleNode.hidden = false;
    }

    // Fold an embedded page's marked header into the modal header: hide the page
    // hero and mirror its breadcrumbs, keeping dynamic leaves in sync.
    syncFrameHeader() {
        let doc = null;
        try { doc = this.frame?.contentDocument; } catch (_) { doc = null; }
        if (this.mode !== "iframe" || !doc || !this.breadcrumbsNode || !this.titleNode) {
            this.showModalTitle();
            return;
        }
        const hero = doc.querySelector("[data-embed-header]");
        const source = doc.querySelector("[data-embed-breadcrumbs]");
        if (!hero || !source) {
            this.showModalTitle();
            return;
        }
        hero.style.display = "none";
        this.stopHeaderObserver();
        this.sourceBreadcrumbs = source;
        const render = () => {
            if (!this.breadcrumbsNode || !this.titleNode || !source.isConnected) return;
            if (hasFocusedBreadcrumbField(this.breadcrumbsNode)) return;
            this.breadcrumbsNode.replaceChildren(...[...source.childNodes].map((node) => node.cloneNode(true)));
            syncBreadcrumbSelects(this.breadcrumbsNode, source);
            const sourceLinks = [...source.querySelectorAll("a")];
            const cloneLinks = [...this.breadcrumbsNode.querySelectorAll("a")];
            cloneLinks.forEach((link, index) => {
                const original = sourceLinks[index];
                if (original?.href) link.setAttribute("data-href", original.href);
            });
            this.breadcrumbsNode.hidden = false;
            this.titleNode.hidden = true;
            this.breadcrumbsNode.querySelector('input[data-embed-field][aria-invalid="true"]')?.focus();
        };
        this.renderBreadcrumbs = render;
        render();
        if (typeof MutationObserver === "function") {
            this.headerObserver = new MutationObserver(render);
            this.headerObserver.observe(source, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["hidden", "href", "disabled", "readonly", "style", "aria-invalid", "data-embed-status"] });
        }
    }

    startContent() {
        if (this.closed) return;
        if (this.mode === "component") {
            this.contentReady = this.mountComponentContent();
        } else if (this.frameUrl()) {
            this.contentReady = this.startFrameContent();
        } else {
            this.setState("No content configured.");
        }
    }

    afterUnload() {
        this.closed = true;
        this.dialog?.removeEventListener("keydown", this.handleComponentEscape);
        this.dialog?.removeEventListener("cancel", this.handleDialogCancel);
        this.cancelLoading();
    }

    // A native cancel of this dialog must not remove a guarded frame without asking it first.
    handleDialogCancel = (event) => {
        if (event.target !== this.dialog || !this.hasCloseGuard()) return;
        event.preventDefault();
        void this.closeModal();
    };

    // Escape on this dialog's own controls closes a component with a discard check, or a frame whose page guards its
    // closing, through closeModal(). It runs before the shell's preventModalEscape, which suppresses the native cancel.
    // Escape handled elsewhere first, and Escape in a nested dialog, are left alone.
    handleComponentEscape = (event) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        if (event.target?.closest?.('dialog') !== this.dialog) return;
        if (this.mode === 'component') {
            if (typeof this.componentPresenter()?.confirmDiscardChanges !== 'function') return;
        } else if (this.mode !== 'iframe' || !this.hasCloseGuard()) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        void this.closeModal();
    };

    cancelLoading() {
        this.loadController.abort();
        this.stopFrameReadyWait?.();
        this.stopFrameNavigationWatch?.();
        this.finishWait?.();
        this.stopHeaderObserver();
        if (this.frame) {
            this.frame.removeAttribute("src");
            this.frame.remove();
            this.frame = null;
        }
        this.componentHost?.remove();
        this.componentHost = null;
        this.contentProxy = null;
        this.runId += 1;
        this.stopResize?.();
        this.stopDrag?.();
        this.clearRetry();
    }

    attr(name) {
        const value = this.element.getAttribute(`data-${name}`);
        return value === null ? "" : value;
    }

    frameUrl() {
        return this.attr("iframe-url") || this.attr("url");
    }

    componentProps() {
        return parsePropsAttribute(this.attr("props"));
    }

    setState(message, busy = false) {
        this.loadingMessage = message;
        this.loadingBusy = busy;
        this.renderLoadingState();
    }

    renderLoadingState() {
        if (!this.stateNode) return;
        const message = this.loadingMessage || (this.element.expandedLoaderCount > 0 ? "Loading…" : "");
        const busy = this.loadingMessage ? this.loadingBusy : Boolean(message);
        this.stateNode.hidden = !message;
        this.body?.setAttribute("aria-busy", String(busy));
        if (this.stateSpinner) this.stateSpinner.hidden = !busy;
        if (this.stateMessage) this.stateMessage.textContent = message;
    }

    clearRetry() {
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }
    }

    ensurePositioned() {
        if (!this.dialog) return;
        if (!this.dialog.dataset.expandedPositioned) {
            const rect = this.dialog.getBoundingClientRect();
            this.dialog.style.left = `${rect.left}px`;
            this.dialog.style.top = `${rect.top}px`;
            this.dialog.classList.add("expanded-modal-positioned");
            this.dialog.dataset.expandedPositioned = "true";
        }
    }

    setFullscreen(value) {
        if (!this.dialog) return;
        this.ensurePositioned();
        const isFullscreen = typeof value === "boolean"
            ? value
            : !this.dialog.classList.contains("is-fullscreen");
        if (isFullscreen) this.stopDrag?.();
        if (isFullscreen && !this.dialog.classList.contains("is-fullscreen")) {
            const rect = this.dialog.getBoundingClientRect();
            this.prevRect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
        }
        this.dialog.classList.toggle("is-fullscreen", isFullscreen);
        if (!isFullscreen && this.prevRect) {
            this.dialog.style.left = `${this.prevRect.left}px`;
            this.dialog.style.top = `${this.prevRect.top}px`;
            const width = Math.min(this.prevRect.width, window.innerWidth);
            const height = Math.min(this.prevRect.height, window.innerHeight);
            this.dialog.style.width = `${width}px`;
            this.dialog.style.height = `${height}px`;
            this.dialog.style.left = `${Math.max(0, Math.min(this.prevRect.left, window.innerWidth - width))}px`;
            this.dialog.style.top = `${Math.max(0, Math.min(this.prevRect.top, window.innerHeight - height))}px`;
        }
        this.fullscreenButton?.setAttribute("aria-pressed", isFullscreen ? "true" : "false");
    }

    toggleFullscreen() {
        this.setFullscreen();
    }

    startResize(event, dir) {
        if (!this.dialog) return;
        this.ensurePositioned();
        if (this.dialog.classList.contains("is-fullscreen")) return;
        event.preventDefault();
        event.stopPropagation();
        this.stopResize?.();
        const dialog = this.dialog;
        const startRect = dialog.getBoundingClientRect();
        const startX = event.clientX;
        const startY = event.clientY;

        const onMove = (moveEvent) => {
            const dx = moveEvent.clientX - startX;
            const dy = moveEvent.clientY - startY;
            let { left, top, width, height } = startRect;
            if (dir.includes("e")) width = startRect.width + dx;
            if (dir.includes("s")) height = startRect.height + dy;
            if (dir.includes("w")) { width = startRect.width - dx; left = startRect.left + dx; }
            if (dir.includes("n")) { height = startRect.height - dy; top = startRect.top + dy; }
            width = Math.max(MIN_WIDTH, width);
            height = Math.max(MIN_HEIGHT, height);
            if (dir.includes("w") && width === MIN_WIDTH) left = startRect.right - MIN_WIDTH;
            if (dir.includes("n") && height === MIN_HEIGHT) top = startRect.bottom - MIN_HEIGHT;
            dialog.style.left = `${left}px`;
            dialog.style.top = `${top}px`;
            dialog.style.width = `${width}px`;
            dialog.style.height = `${height}px`;
        };
        const onUp = () => {
            window.removeEventListener("pointermove", onMove, true);
            window.removeEventListener("pointerup", onUp, true);
            window.removeEventListener("pointercancel", onUp, true);
            this.stopResize = null;
        };
        this.stopResize = onUp;
        window.addEventListener("pointercancel", onUp, true);
        window.addEventListener("pointermove", onMove, true);
        window.addEventListener("pointerup", onUp, true);
    }

    bindResizeHandles() {
        const handles = this.element.querySelectorAll(".expanded-modal-resize-handle");
        for (const handle of handles) {
            handle.addEventListener("pointerdown", (event) => this.startResize(event, handle.dataset.resizeDir));
        }
    }

    bindHeaderDrag() {
        const header = this.element.querySelector(".expanded-modal-header");
        header?.addEventListener("pointerdown", (event) => this.startDrag(event));
    }

    startDrag(event) {
        if (!this.dialog || event.button !== 0) return;
        if (this.dialog.classList.contains("is-fullscreen")) return;
        if (event.target?.closest?.("button, a, input, select, textarea, [data-local-action]")) return;
        event.preventDefault();
        this.ensurePositioned();
        this.stopResize?.();
        const dialog = this.dialog;
        const startRect = dialog.getBoundingClientRect();
        const offsetX = event.clientX - startRect.left;
        const offsetY = event.clientY - startRect.top;

        const onMove = (moveEvent) => {
            const maxLeft = Math.max(0, window.innerWidth - dialog.offsetWidth);
            const maxTop = Math.max(0, window.innerHeight - dialog.offsetHeight);
            const left = Math.min(Math.max(0, moveEvent.clientX - offsetX), maxLeft);
            const top = Math.min(Math.max(0, moveEvent.clientY - offsetY), maxTop);
            dialog.style.left = `${left}px`;
            dialog.style.top = `${top}px`;
        };
        const onUp = () => {
            window.removeEventListener("pointermove", onMove, true);
            window.removeEventListener("pointerup", onUp, true);
            window.removeEventListener("pointercancel", onUp, true);
            this.stopDrag = null;
        };
        this.stopDrag = onUp;
        window.addEventListener("pointercancel", onUp, true);
        window.addEventListener("pointermove", onMove, true);
        window.addEventListener("pointerup", onUp, true);
    }

    isFrameReady() {
        try {
            const doc = this.frame?.contentDocument;
            if (!doc || doc.URL === "about:blank") return false;
            const expectedTitle = this.attr("ready-title");
            if (expectedTitle && String(doc.title || "").trim() !== expectedTitle) return false;
            if (!doc.body || /upstream_unavailable/.test(doc.body.textContent || "")) return false;
            const selector = this.attr("loading-selector") || DEFAULT_LOADING_SELECTOR;
            return !doc.querySelector(selector);
        } catch {
            return false;
        }
    }

    waitForFrameReady(frame) {
        const selector = this.attr("loading-selector") || DEFAULT_LOADING_SELECTOR;
        const doc = frame.contentDocument;
        if (!selector || !doc?.documentElement || !doc.querySelector(selector)) return false;
        this.setState("Loading…", true);
        const signal = this.loadController.signal;
        const stop = () => {
            observer.disconnect();
            clearTimeout(timeout);
            signal.removeEventListener('abort', stop);
            if (this.stopFrameReadyWait === stop) this.stopFrameReadyWait = null;
        };
        const observer = new MutationObserver(() => {
            if (signal.aborted || frame !== this.frame) { stop(); return; }
            if (!this.isFrameReady()) return;
            stop();
            this.clearRetry();
            this.syncFrameHeader();
            this.setState("");
        });
        const timeout = setTimeout(() => {
            stop();
            if (!signal.aborted && frame === this.frame) this.setState("Not responding. Use Reload to try again.");
        }, 30_000);
        this.stopFrameReadyWait = stop;
        signal.addEventListener('abort', stop, { once: true });
        observer.observe(doc.documentElement, { attributes: true, childList: true, subtree: true });
        return true;
    }

    observeFrameNavigation(frame) {
        this.stopFrameNavigationWatch?.();
        const controller = new AbortController();
        this.stopFrameNavigationWatch = () => controller.abort();
        const current = () => !this.closed && !this.loadController.signal.aborted && frame === this.frame;
        try {
            frame.contentWindow?.addEventListener("pagehide", () => {
                if (!current()) return;
                this.stopFrameReadyWait?.();
                this.setState("Loading…", true);
            }, { signal: controller.signal });
            frame.contentWindow?.addEventListener("pageshow", (event) => {
                if (!event.persisted || !current()) return;
                if (this.isFrameReady()) this.setState("");
                else this.waitForFrameReady(frame);
            }, { signal: controller.signal });
        } catch (_) { /* Cross-origin frames cannot expose their document lifecycle. */ }
    }

    loadFrame(query = "") {
        if (!this.frame) return;
        const base = this.frameUrl();
        this.frame.setAttribute("src", query ? `${base}${base.includes("?") ? "&" : "?"}${query}` : base);
    }

    scheduleRetry() {
        if (this.loadController.signal.aborted) return;
        this.clearRetry();
        if (this.retryCount >= MAX_RETRIES) {
            this.setState("Not responding. Use Reload to try again.");
            return;
        }
        this.retryCount += 1;
        this.setState("Loading…", true);
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            this.loadFrame(`expandedRetry=${Date.now()}`);
        }, RETRY_DELAY_MS);
    }

    async startFrameContent() {
        const signal = this.loadController.signal;
        const runId = ++this.runId;
        this.setState("Loading…", true);
        const agentRef = this.attr("agent-ref");
        if (agentRef) {
            const runtime = await this.ensureAgentRuntime(agentRef, signal);
            if (runId !== this.runId || !this.element.isConnected) return;
            if (AGENT_REF_PATTERN.test(agentRef)) {
                const ready = await this.waitForAgent(agentRef, runId, signal, runtime);
                if (!ready || runId !== this.runId || !this.element.isConnected) return;
            }
        }
        this.setState("Loading…", true);
        this.mountFrameContent();
    }

    waitForNextProbe(milliseconds) {
        if (this.closed) return Promise.resolve();
        return new Promise(resolve => {
            const timer = setTimeout(() => finish(), milliseconds);
            const finish = () => {
                clearTimeout(timer);
                this.finishWait = null;
                resolve();
            };
            this.finishWait = finish;
        });
    }

    async waitForAgent(agentRef, runId, signal, initialRuntime = null) {
        const fetchImpl = (url, options) => fetch(url, {
            ...options,
            signal: options?.signal ? AbortSignal.any([options.signal, signal]) : signal
        });
        const label = this.attr("title") || "Panel";
        this.setState("Loading…", true);
        try {
            await waitForAgentRuntimeAvailability({
                agentRef,
                label,
                cancelled: () => signal.aborted || runId !== this.runId,
                initialRuntime: initialRuntime?.running === true ? initialRuntime : null,
                readRuntime: ref => readMarketplaceAgent(ref, { signal }),
                wait: ms => this.waitForNextProbe(ms),
                operation: async () => {
                    signal.throwIfAborted();
                    await probeAgentRuntimeRouteStability(agentRef, { fetchImpl, wait: ms => this.waitForNextProbe(ms) });
                    signal.throwIfAborted();
                    await probeAgentRuntimeTargetAndMcp(
                        () => probeAgentRuntimeTarget(new URL(this.frameUrl(), window.location.origin), fetchImpl, { signal }),
                        () => probeAgentRuntimeMcp(agentRef, assistosSDK)
                    );
                    signal.throwIfAborted();
                    return null;
                }
            });
            return true;
        } catch (error) {
            if (!signal.aborted && runId === this.runId) {
                console.error(`[expanded-modal] Failed to start ${agentRef}:`, error);
                this.setState(String(error?.message || `${label} is unavailable.`));
            }
            return false;
        }
    }

    mountFrameContent() {
        if (!this.body || this.loadController.signal.aborted) return;
        const frame = document.createElement("iframe");
        frame.className = "expanded-modal-frame";
        frame.setAttribute("title", this.attr("title") || "Panel");
        frame.setAttribute("referrerpolicy", "no-referrer");
        frame.setAttribute("allow", this.attr("allow") || DEFAULT_ALLOW);
        frame.addEventListener("load", () => {
            if (this.loadController.signal.aborted || frame !== this.frame) return;
            this.stopFrameReadyWait?.();
            if (frame.contentDocument?.URL === "about:blank") return;
            this.observeFrameNavigation(frame);
            this.observeFrameGuard();
            this.syncFrameHeader();
            if (this.isFrameReady()) {
                this.clearRetry();
                this.setState("");
            } else if (!this.waitForFrameReady(frame)) {
                this.scheduleRetry();
            }
        });
        this.frame = frame;
        this.loadFrame();
        this.body.insertBefore(frame, this.body.firstChild);
    }

    async mountComponentContent() {
        const componentName = this.attr("component");
        if (!componentName || !this.body) return;
        const props = this.componentProps();
        const host = document.createElement("div");
        host.className = "expanded-modal-component";
        this.componentHost = host;
        this.body.appendChild(host);
        this.setState("Loading…", true);
        try {
            const webSkel = assistOS?.UI;
            if (typeof webSkel?.ensureComponentRegistered === "function") {
                await webSkel.ensureComponentRegistered(componentName);
            }
            if (this.closed || !host.isConnected) return;
            const attributes = { "data-presenter": componentName };
            for (const [key, value] of Object.entries(props)) {
                attributes[`data-${key}`] = value === null || value === undefined ? "" : String(value);
            }
            const element = webSkel.createElement(componentName, host, props, attributes, true);
            this.contentProxy = element;
            this.appliedProps = JSON.stringify(props);
            const node = element.element?.deref?.();
            if (!await waitForComponentReady(node, () => this.closed || !host.isConnected)) return;
            if (typeof requestAnimationFrame === "function") await new Promise(requestAnimationFrame);
            if (this.closed || !host.isConnected) return;
            const reloadButton = this.element.querySelector("#expandedModalReload");
            if (reloadButton) reloadButton.hidden = typeof this.componentPresenter()?.getReloadProps !== "function";
            this.setState("");
        } catch (error) {
            if (this.closed) return;
            console.error(`[expanded-modal] Failed to mount ${componentName}:`, error);
            this.setState("This panel could not be loaded.");
        }
    }

    async updateDescriptor(descriptor) {
        if (descriptor.pluginKey) this.pluginKey = descriptor.pluginKey;
        if (descriptor.panelNavigation) this.panelNavigation = descriptor.panelNavigation;
        const revision = this.descriptorRevision = (this.descriptorRevision || 0) + 1;
        if (descriptor.title) {
            this.element.querySelector("#expandedModalTitle").textContent = descriptor.title;
            this.frame?.setAttribute("title", descriptor.title);
        }
        if (!this.initialSizeApplied) {
            this.initialSizeApplied = true;
            this.setFullscreen(descriptor.fullscreen !== false && descriptor.fullscreen !== "false");
            // Allow the shell and its loader to paint before importing plugin content.
            this.startReady = new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)))
                .then(() => {
                    if (this.element.isConnected) this.startContent();
                });
        }
        await this.startReady;
        await this.contentReady;
        if (!this.element.isConnected || revision !== this.descriptorRevision || !descriptor.props) return;
        const serialized = JSON.stringify(descriptor.props);
        if (serialized === this.appliedProps) return;
        this.appliedProps = serialized;
        const presenter = this.contentProxy?.element?.deref?.()?.webSkelPresenter;
        try {
            if (typeof presenter?.updateModalProps === "function") {
                await presenter.updateModalProps(descriptor.props);
            } else if (this.contentProxy) {
                Object.assign(this.contentProxy, descriptor.props);
            }
        } catch (error) {
            console.error("[expanded-modal] Failed to update panel:", error);
            this.setState("This panel could not be updated.");
        }
    }

    async ensureAgentRuntime(agentRef, signal) {
        try {
            return await ensureMarketplaceAgentRunning(agentRef, { signal });
        } catch (error) {
            if (!signal.aborted) console.error(`[expanded-modal] Failed to start ${agentRef}:`, error);
            return null;
        }
    }

    componentPresenter() {
        return this.contentProxy?.element?.deref?.()?.webSkelPresenter;
    }

    async reloadContent() {
        if (this.closed || this.reloading) return;
        if (this.mode === "component") {
            const presenter = this.componentPresenter();
            if (typeof presenter?.getReloadProps !== "function") return;
            if (presenter.confirmDiscardChanges?.('reload') === false) return;
            const props = presenter.getReloadProps();
            this.reloading = true;
            try {
                this.componentHost?.remove();
                this.contentProxy = null;
                this.element.setAttribute('data-props', JSON.stringify(props));
                this.contentReady = this.mountComponentContent();
                await this.contentReady;
            } finally {
                this.reloading = false;
            }
            return;
        }
        if (this.mode !== "iframe") return;
        this.cancelLoading();
        this.loadController = new AbortController();
        this.retryCount = 0;
        this.clearRetry();
        if (this.frame) {
            this.frame.remove();
            this.frame = null;
        }
        void this.startFrameContent();
    }

    openInNewTab() {
        if (typeof window === "undefined") return;
        try {
            const url = resolveExpandedPanelUrl({
                location: window.location,
                mode: this.mode,
                frame: this.frame,
                frameUrl: this.mode === 'iframe' ? this.frameUrl() : '',
                presenter: this.componentPresenter(),
                pluginKey: this.pluginKey || this.attr('plugin-key'),
                navigation: this.panelNavigation,
                agentRef: this.mode === 'iframe' ? this.attr('agent-ref') : '',
            });
            if (!url) throw new Error('This panel has no page to open in a new tab.');
            window.open(url, "_blank", "noopener,noreferrer");
        } catch (error) {
            globalThis.assistOS?.showToast?.(error.message, 'error', 6000);
        }
    }

    // Records whether the newly loaded frame document offers the close guard.
    observeFrameGuard() {
        try {
            const doc = this.frame?.contentDocument;
            this.frameGuarded = typeof this.frame?.contentWindow?.[FRAME_CLOSE_GUARD] === "function";
            if (this.frameGuarded && doc) this.guardedDocuments.add(doc);
        } catch (_) {
            // A newly loaded document that cannot be read offers no guard.
            this.frameGuarded = false;
        }
    }

    // The frame's close guard, and whether closing must be refused without one. A document that offered the guard
    // cannot approve its own removal by losing the hook or by becoming unreadable.
    frameCloseGuard() {
        if (this.mode !== "iframe" || !this.frame) return { hook: null, guarded: false };
        try {
            const doc = this.frame.contentDocument;
            const hook = this.frame.contentWindow?.[FRAME_CLOSE_GUARD];
            if (typeof hook === "function") {
                if (doc) this.guardedDocuments.add(doc);
                this.frameGuarded = true;
                return { hook, guarded: true };
            }
            return { hook: null, guarded: Boolean(doc && this.guardedDocuments.has(doc)) };
        } catch (_) {
            return { hook: null, guarded: this.frameGuarded };
        }
    }

    hasCloseGuard() {
        return this.frameCloseGuard().guarded;
    }

    // Resolves true when the panel may be closed or replaced now. The frame's guard may ask its user and has no time
    // limit; only a literal true approves. Removing or reloading the frame meanwhile answers false, because a document
    // that is gone cannot settle its own answer. Concurrent requests share one preparation.
    prepareClose(reason) {
        if (this.closed) return Promise.resolve(true);
        if (this.closePreparation) return this.closePreparation;
        const frame = this.frame;
        const { hook, guarded } = this.frameCloseGuard();
        if (!hook) return Promise.resolve(!guarded);
        const signal = this.loadController.signal;
        const preparation = new Promise((resolve) => {
            if (signal.aborted) {
                resolve(false);
                return;
            }
            const removed = () => resolve(false);
            signal.addEventListener("abort", removed, { once: true });
            Promise.resolve().then(() => hook(reason)).then((result) => {
                signal.removeEventListener("abort", removed);
                resolve(result === true && !signal.aborted && this.frame === frame);
            }, (error) => {
                signal.removeEventListener("abort", removed);
                console.warn("[expanded-modal] The panel content could not prepare to close:", error);
                resolve(false);
            });
        });
        this.closePreparation = preparation;
        void preparation.then(() => {
            if (this.closePreparation === preparation) this.closePreparation = null;
        });
        return preparation;
    }

    async notifyFrameUserClose() {
        try {
            const frameWindow = this.frame?.contentWindow;
            const hook = frameWindow?.__onExpandedModalClose;
            if (typeof hook !== "function") return;
            // The hook resolves after it stops local media and disconnects the room. It performs
            // no unbounded network waits, so closing stays prompt.
            await hook();
        } catch (_) {
            // Cross-origin, unloaded, or failing hooks must never block closing the panel.
        }
    }

    async closeModal() {
        if (this.closed || this.closing) return;
        if (this.mode === "component" && this.componentPresenter()?.confirmDiscardChanges?.('close') === false) return;
        this.closing = true;
        try {
            // A guarded page may ask first; refusing keeps the identical frame.
            if (!await this.prepareClose("close") || this.closed) return;
            // Disconnect and release embedded content (room, tracks) before the frame is removed.
            await this.notifyFrameUserClose();
            this.closed = true;
            this.cancelLoading();
            clearPluginPanelLocation(window.location, window.history, this.pluginKey);
            assistOS.UI.closeModal(this.element);
        } finally {
            this.closing = false;
        }
    }

    completeComponent(payload) {
        if (this.closed) return;
        this.closed = true;
        this.cancelLoading();
        clearPluginPanelLocation(window.location, window.history, this.pluginKey);
        assistOS.UI.closeModal(this.element, payload);
    }
}
