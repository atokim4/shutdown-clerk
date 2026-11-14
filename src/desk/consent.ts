/**
 * Consent before the site's own code contacts GitHub for the visitor.
 *
 * The runtime's consent card covers peer agent sites and MCP servers. Reading a repository is a site action, so
 * the runtime runs it without asking (its effect is "read"). GitHub is still a third-party origin, and the
 * spec's default (MVP 0.2 section 3.2, "Consent") is to name the origin and the purpose and get approval before
 * each contact. This gate does that for GitHub, with the same "allow once / allow for this visit / decline"
 * choice. Without a UI attached it declines: a headless page never contacts GitHub on its own.
 */

export interface GitHubContact {
  /** owner/repo[@ref] as the visitor or the agent wrote it, after parsing. */
  repo: string;
  /** Origins the scan contacts, in order. */
  origins: readonly string[];
  /** One line on what is requested from each origin. */
  purpose: string;
}

export type ConsentAnswer = "allow" | "always" | "decline";
export type ConsentPrompt = (contact: GitHubContact) => Promise<ConsentAnswer>;

export const GITHUB_ORIGINS = ["https://api.github.com", "https://raw.githubusercontent.com"] as const;

export class GitHubConsent {
  private remembered = false;

  constructor(private prompt: ConsentPrompt | null = null) {}

  /** Attach (or detach) the page's dialog. */
  attach(prompt: ConsentPrompt | null): void {
    this.prompt = prompt;
  }

  /** True when the visitor chose "allow for this visit". Lasts for the tab, never stored. */
  get rememberedForVisit(): boolean {
    return this.remembered;
  }

  forget(): void {
    this.remembered = false;
  }

  async ask(contact: GitHubContact): Promise<boolean> {
    if (this.remembered) return true;
    if (!this.prompt) return false;
    const answer = await this.prompt(contact);
    if (answer === "always") this.remembered = true;
    return answer === "allow" || answer === "always";
  }
}
