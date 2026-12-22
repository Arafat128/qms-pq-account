import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (f: string) => readFileSync(new URL(f, import.meta.url), "utf8");

describe("Home tab history and scroll clearance", () => {
  it("does not duplicate the dedicated History tab with an inline Home preview", () => {
    const home = read("./Home.tsx");
    expect(home).not.toContain("home-history");
    expect(home).not.toContain("home-see-all");
    expect(home).not.toContain("See All");
    expect(home).not.toContain('type: "getActivity"');
    expect(home).not.toContain("History preview");
  });

  it("keeps the dedicated Activity tab wired to history loading", () => {
    const activity = read("./Activity.tsx");
    const popup = read("../PopupApp.tsx");
    expect(activity).toContain('type: "getActivity"');
    expect(activity).toContain('data-testid="activity-list"');
    expect(popup).toContain('route.name === "activity" && <Activity />');
    expect(popup).toContain('data-testid={`tab-${t.name}`}');
  });

  it("gives the popup scroll container enough bottom padding to clear the floating tab bar", () => {
    const css = read("../../styles.css");
    expect(css).toMatch(/\.content \{\s*(?:\/\*[\s\S]*?\*\/\s*)?padding:\s*8px 14px 108px;/);
    expect(css).toContain(".tabbar-dock");
  });
});
