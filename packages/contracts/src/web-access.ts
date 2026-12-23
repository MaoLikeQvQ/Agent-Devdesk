export type WebAccessMode = "off" | "auto" | "always";
export type WebSearchProvider = "none" | "exa-mcp" | "searxng" | "tavily" | "exa";

export interface WebAccessSettingsView {
  revision: number;
  mode: WebAccessMode;
  provider: WebSearchProvider;
  searxngUrl: string;
  hasKey: { tavily: boolean; exa: boolean };
  /** A configuration check. No DNS lookup or test query is made when settings are opened. */
  searchReady: boolean;
}

export interface WebAccessSave {
  revision: number;
  mode: WebAccessMode;
  provider: WebSearchProvider;
  searxngUrl?: string;
  /** Omit to keep the selected provider's key. Use null to remove it. */
  apiKey?: string | null;
}

export interface WebSource {
  url: string;
  title: string;
  retrievedAt: string;
  tool: "web_search" | "web_fetch";
  provider: Exclude<WebSearchProvider, "none"> | "direct";
}
