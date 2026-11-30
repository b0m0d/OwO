/** Managed frontend served by OwO alongside the desktop workbench. */
export function isOwOPage(): boolean {
  return globalThis.location?.pathname === "/owobot/";
}

export type OwobotModels = {
  home: string;
  entries: Array<{ id: string; label: string }>;
};

export function readOwobotModels(): OwobotModels {
  const empty = { home: "", entries: [] };
  try {
    const supplied = window.frameElement?.getAttribute("data-owo-models");
    return supplied ? JSON.parse(supplied) as OwobotModels : empty;
  } catch {
    return empty;
  }
}

export function collaborationPath(path: string): string {
  if (!isOwOPage() || !path.startsWith("/api/")) return path;
  const group = new URLSearchParams(location.search).get("group");
  if (!group) return "/owobot" + path;
  const url = new URL("/owobot" + path, location.origin);
  url.searchParams.set("owoProject", group);
  return url.pathname + url.search;
}
