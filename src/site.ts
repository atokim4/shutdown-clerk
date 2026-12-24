import "./styles.css";
import type { ConsentAnswer, GitHubContact } from "./desk/consent.ts";
import { plan, summarize } from "./desk/desk.ts";
import { desk } from "./desk/instance.ts";
import { browserReader, checkSite, type Kernel, type Report } from "./check/check.ts";
import { deskActions } from "./desk/actions.ts";
import { LOCAL_MODEL, LOCAL_ROUTER_URL, LocalRouter } from "./local-llm/router.ts";
import { WorkerBackend, type DownloadPlan } from "./local-llm/worker-backend.ts";
import { registerWebMcp } from "./webmcp.ts";
import { el, renderPlan, renderSummary, renderTimetable } from "./ui/render.ts";

/**
 * The page: a manual scan form and the timetable, which work without any AI, and the agent runtime mounted
 * in #agent-app. Both use the same Desk, so a scan made by hand can be explained by the agents and the other
 * way round.
 */

const GREETING =
  "Ask me what breaks in a public GitHub repository before a date, for example: what breaks in owner/repo before March 2027? I read the repository in this browser after you agree, and answer with the file, line and date of each finding. The linked table and the fix plan appear under the chat.";

interface Choice<T extends string> {
  value: T;
  label: string;
  secondary?: boolean;
}

let dialogCount = 0;

/**
 * A consent card (MVP 0.2 sections 3.2 and 5: name the origin and the purpose, ask before the contact).
 * Focus lands on the heading, which Enter cannot activate, so a stray Enter allows nothing; Escape declines.
 */
function askConsent<T extends string>(title: string, body: HTMLElement[], choices: Choice<T>[], declined: T): Promise<T> {
  return new Promise((resolve) => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const titleId = `consent-title-${++dialogCount}`;
    const heading = el("h2", { id: titleId, tabindex: "-1" }, title);
    const dialog = el("dialog", { class: "consent", "aria-labelledby": titleId }, heading, ...body);
    const buttons = el(
      "div",
      { class: "consent-actions" },
      ...choices.map((c) => el("button", { type: "button", "data-answer": c.value, ...(c.secondary ? { class: "secondary" } : {}) }, c.label)),
    );
    for (const b of buttons.querySelectorAll("button")) b.addEventListener("click", () => dialog.close(b.dataset.answer));
    dialog.append(buttons);
    dialog.addEventListener("close", () => {
      const answer = choices.find((c) => c.value === dialog.returnValue)?.value ?? declined;
      dialog.remove();
      opener?.focus();
      resolve(answer);
    });
    document.body.append(dialog);
    dialog.showModal();
    heading.focus();
  });
}

/** The page's own consent card for GitHub reads. */
function askGitHub(contact: GitHubContact): Promise<ConsentAnswer> {
  return askConsent<ConsentAnswer>(
    `Read ${contact.repo} from GitHub?`,
    [
      el("p", {}, "Your browser will contact:"),
      el("ul", {}, ...contact.origins.map((o) => el("li", {}, el("code", {}, o)))),
      el("p", {}, contact.purpose),
      el("p", { class: "muted" }, "Nothing is sent to this site or stored. Your network's GitHub limit is 60 API calls an hour; each scan uses 2."),
    ],
    [
      { value: "allow", label: "Read it once" },
      { value: "always", label: "Allow GitHub for this visit" },
      { value: "decline", label: "Don't read it", secondary: true },
    ],
    "decline",
  );
}

/** Asks before the one-time model download from Hugging Face. */
async function askModelDownload(plan: DownloadPlan): Promise<boolean> {
  const cpu = plan.device === "wasm";
  const answer = await askConsent(
    `Download the in-browser model (about ${plan.mb} MB)?`,
    [
      el("p", {}, `The assistant runs ${LOCAL_MODEL.label} inside this tab, so no AI provider and no key are needed. Your browser will download it once from:`),
      el("ul", {}, el("li", {}, el("code", {}, plan.origin))),
      el("p", {}, "It is cached by your browser for the next visit. Your questions and the scan results stay in this tab."),
      el(
        "p",
        { class: cpu ? "warn" : "muted" },
        cpu
          ? "This browser has no WebGPU, so the model would run on the CPU. Expect minutes per answer, not seconds. With your own AI key (AI model settings below) answers take seconds."
          : "This browser has WebGPU, so the model runs on your graphics card.",
      ),
      el("p", { class: "muted" }, "Model licence: ", el("a", { href: LOCAL_MODEL.licenseUrl, target: "_blank", rel: "noopener noreferrer" }, LOCAL_MODEL.license), "."),
    ],
    [
      { value: "yes", label: `Download ${plan.mb} MB` },
      { value: "no", label: "Not now", secondary: true },
    ],
    "no",
  );
  return answer === "yes";
}

/** The `browser://local` router: registered with the runtime before it boots, so the manifest's default works. */
async function registerLocalRouter(siteBase: string): Promise<void> {
  const llm = (await import(/* @vite-ignore */ new URL("runtime/llm.js", siteBase).href)) as {
    registerBrowserRouter: (url: string, router: LocalRouter) => void;
  };
  const status = document.querySelector<HTMLElement>("#model-status");
  const backend = new WorkerBackend({
    approve: askModelDownload,
    onProgress: (fraction) => {
      if (!status) return;
      status.textContent = fraction < 1 ? `Downloading the in-browser model: ${Math.floor(fraction * 100)}%` : "Download finished. Starting the in-browser model…";
    },
    onReady: (device) => {
      if (status) status.textContent = `In-browser model ready (${LOCAL_MODEL.label}, ${device === "webgpu" ? "WebGPU" : "CPU"}).`;
    },
  });
  llm.registerBrowserRouter(LOCAL_ROUTER_URL, new LocalRouter(backend));
}

/**
 * Under the chat: the exact scan the agents read, rendered by the page, not by the model. A small model can
 * garble a line number or add advice of its own; this table is the checkers' result as it is.
 */
function setupAgentScanPanel(): void {
  const box = document.querySelector<HTMLElement>("#agent-scan");
  if (!box) return;
  desk.onScan((scanned, { source, before }) => {
    // The form shows its own result; WebMCP scans have no chat answer to stand behind.
    if (source !== "agent") return;
    const fixes = plan(scanned, before);
    box.replaceChildren(
      el("h3", {}, `The scan behind the answer (${scanned.id})`),
      el(
        "p",
        { class: "muted" },
        `Rendered by the page from the checkers' result${before ? `, deadlines up to ${before}` : ", every date"}. If the answer above differs, this table is right.`,
      ),
      renderSummary(summarize(scanned, before)),
      ...(fixes.steps.length ? [el("h3", {}, "Fix plan, soonest first"), renderPlan(fixes)] : []),
    );
    box.hidden = false;
  });
}

function setupManualScan(): void {
  const form = document.querySelector<HTMLFormElement>("#scan-form");
  const out = document.querySelector<HTMLElement>("#scan-result");
  if (!form || !out) return;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = new FormData(form);
    const repo = String(data.get("repo") ?? "");
    const before = String(data.get("before") ?? "") || undefined;
    const button = form.querySelector("button");
    button?.setAttribute("disabled", "");
    out.replaceChildren(el("p", { class: "muted", role: "status" }, `Reading ${repo.trim() || "the repository"}…`));
    try {
      const scanned = await desk.scan(repo);
      if ("ok" in scanned) {
        out.replaceChildren(el("p", { class: "error", role: "alert" }, scanned.reason));
        return;
      }
      const fixes = plan(scanned, before);
      out.replaceChildren(
        renderSummary(summarize(scanned, before)),
        ...(fixes.steps.length ? [el("h3", {}, "Fix plan, soonest first"), renderPlan(fixes)] : []),
        el("p", { class: "muted" }, `Scan ${scanned.id}. The assistant can explain it: "Explain ${scanned.id} F1".`),
      );
    } catch (err) {
      console.error("Scan failed", err);
      out.replaceChildren(el("p", { class: "error", role: "alert" }, "The scan stopped with an unexpected error. Try again, or try another repository."));
    } finally {
      button?.removeAttribute("disabled");
    }
  });
}

function renderCheck(report: Report): HTMLElement {
  const label = { pass: "pass", fail: "fail", skip: "skip", error: "n/a" } as const;
  const verdict = report.failedMust
    ? `${report.failedMust} MUST check${report.failedMust === 1 ? "" : "s"} failed.`
    : "Every MUST check passed.";
  return el(
    "div",
    { class: "check-report" },
    el(
      "p",
      { class: report.failedMust ? "error" : "ok" },
      verdict,
      report.failedRequired ? ` ${report.failedRequired} required-content item(s) missing.` : "",
      report.inconclusive ? ` ${report.inconclusive} check(s) could not run: a file could not be read.` : "",
    ),
    el(
      "table",
      {},
      el("thead", {}, el("tr", {}, ...["Result", "Level", "§", "Check", "Detail"].map((h) => el("th", { scope: "col" }, h)))),
      el(
        "tbody",
        {},
        ...report.results.map((r) =>
          el(
            "tr",
            { class: `check-${r.outcome === "fail" && r.level !== "MUST" ? "warn" : label[r.outcome]}` },
            el("td", {}, r.outcome === "fail" && r.level !== "MUST" ? "warn" : label[r.outcome]),
            el("td", {}, r.level),
            el("td", {}, r.section),
            el("td", {}, el("code", {}, r.id)),
            el("td", { title: r.rule }, r.detail),
          ),
        ),
      ),
    ),
  );
}

/** The in-page agentweb-check. The browser enforces CORS itself, so a blocked read is the CORS result. */
function setupCheck(): void {
  const form = document.querySelector<HTMLFormElement>("#check-form");
  const out = document.querySelector<HTMLElement>("#check-result");
  if (!form || !out) return;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const url = String(new FormData(form).get("url") ?? "").trim();
    const button = form.querySelector("button");
    button?.setAttribute("disabled", "");
    out.replaceChildren(el("p", { class: "muted", role: "status" }, `Reading the agent files of ${url}…`));
    try {
      const [kernelJs, hoconJs] = await Promise.all([
        import(/* @vite-ignore */ new URL("runtime/kernel.js", document.baseURI).href),
        import(/* @vite-ignore */ new URL("runtime/hocon.js", document.baseURI).href),
      ]);
      const kernel = { ...kernelJs, parseHocon: hoconJs.parseHocon } as Kernel;
      const report = await checkSite(url, { read: browserReader(), kernel, callerOrigin: location.origin });
      out.replaceChildren(renderCheck(report));
    } catch (error) {
      out.replaceChildren(el("p", { class: "error", role: "alert" }, `That URL could not be checked: ${(error as Error).message}`));
    } finally {
      button?.removeAttribute("disabled");
    }
  });
}

function setupTimetable(): void {
  const box = document.querySelector<HTMLElement>("#timetable");
  if (!box) return;
  box.replaceChildren(renderTimetable(desk.deadlines()));
}

interface BootedEngine {
  mockLLM?: boolean;
  keylessLLM?: boolean;
  byokKey?: string;
  onConsent: ((info: unknown) => Promise<string>) | null;
}

async function startAssistant(): Promise<void> {
  const status = document.querySelector<HTMLElement>("#assistant-status");
  const siteBase = new URL("./", document.baseURI).href;
  try {
    await registerLocalRouter(siteBase);
    // The runtime is published as-is under /runtime/, outside the bundle.
    const runtime = (await import(/* @vite-ignore */ new URL("runtime/index.js", siteBase).href)) as {
      boot: (selector: string, opts: Record<string, string>) => Promise<{ engine: BootedEngine }>;
    };
    const { engine } = await runtime.boot("#agent-app", {
      originUrl: siteBase,
      sandboxWorkerUrl: new URL("runtime/sandbox-worker.js", siteBase).href,
    });
    const needsKey = !engine.keylessLLM && (!engine.byokKey || engine.byokKey === "demo");
    if (status) {
      status.textContent = needsKey
        ? "The assistant needs an AI provider key. Add it in AI model settings below. The scan form above works without one."
        : engine.keylessLLM
          ? "Assistant ready. It runs a small model in this tab; your first question asks before downloading it. With your own AI key (settings below) it is faster and more accurate."
          : "Assistant connected.";
    }
    const first = document.querySelector("#ns-msgs .ns-msg.bot");
    if (first && !needsKey) first.textContent = GREETING;
  } catch (error) {
    console.error("Assistant startup failed", error);
    if (status) status.textContent = "The assistant could not load. The scan form above still works.";
  }
}

/** Offers the site actions to an AI agent in the browser through WebMCP, when the browser has it. */
async function setupWebMcp(): Promise<void> {
  const note = document.querySelector<HTMLElement>("#webmcp-status");
  try {
    const { validateData } = (await import(/* @vite-ignore */ new URL("runtime/actions.js", document.baseURI).href)) as {
      validateData: (schema: object, value: unknown, path?: string) => void;
    };
    const { registered } = await registerWebMcp(deskActions(desk, "webmcp"), validateData);
    if (note) {
      note.textContent = registered.length
        ? `WebMCP: this page offers ${registered.length} read-only tools to your browser's AI agent (${registered.join(", ")}).`
        : "WebMCP: your browser does not offer it, so the page's tools are available to the assistant below only.";
    }
  } catch (error) {
    console.warn("WebMCP setup failed", error);
  }
}

desk.consent.attach(askGitHub);
setupManualScan();
setupAgentScanPanel();
setupCheck();
setupTimetable();
await setupWebMcp();
await startAssistant();
