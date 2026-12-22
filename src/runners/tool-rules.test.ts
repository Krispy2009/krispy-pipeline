import { describe, expect, it } from "vitest";
import { bashRuleMatches, matchingBashRule } from "./tool-rules.js";

describe("matchingBashRule (#145)", () => {
  it("matches a prefix rule on the whole words only", () => {
    const rules = ["Bash(gh pr merge:*)"];
    expect(matchingBashRule(rules, "gh pr merge")).toBe("Bash(gh pr merge:*)");
    expect(matchingBashRule(rules, "gh pr merge 12 --squash")).toBe("Bash(gh pr merge:*)");
    expect(matchingBashRule(rules, "gh pr merged")).toBeUndefined();
  });

  it("matches a wildcard rule anywhere it has a star, and treats other characters literally", () => {
    expect(matchingBashRule(["Bash(gh api *merge*)"], "gh api repos/acme/widgets/pulls/3/merge")).toBe("Bash(gh api *merge*)");
    expect(matchingBashRule(["Bash(git push *+*)"], "git push origin +main")).toBe("Bash(git push *+*)");
    expect(matchingBashRule(["Bash(git push *+*)"], "git push origin main")).toBeUndefined();
  });

  it("lets a star cover more than one line", () => {
    const command = "gh api repos/acme/widgets/issues/1/comments -f body='first\nwill merge\nlast'";
    expect(matchingBashRule(["Bash(gh api *merge*)"], command)).toBe("Bash(gh api *merge*)");
  });

  it("returns the first rule that matches", () => {
    const rules = ["Bash(git status:*)", "Bash(gh api *merge*)", "Bash(gh api *PUT*)"];
    expect(matchingBashRule(rules, "gh api -X PUT repos/acme/widgets/pulls/3/merge")).toBe("Bash(gh api *merge*)");
  });

  it("never matches a rule of another tool", () => {
    expect(matchingBashRule(["Read", "Edit(merge)"], "merge")).toBeUndefined();
    expect(bashRuleMatches(["Read"], "Read")).toBe(false);
  });
});
