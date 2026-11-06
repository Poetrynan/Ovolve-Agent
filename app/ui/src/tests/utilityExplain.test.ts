import { describe, it, expect } from "vitest";
import {
  alwaysAllowState,
  scenarioChips,
  enterApproves,
  confirmVariant,
  hasScenarioSemantics,
} from "../lib/confirmScenario";

describe("confirmScenario logic", () => {
  it("hides always allow for critical risk and irreversible flags", () => {
    expect(alwaysAllowState({ riskLevel: "critical" })).toBe("hidden");
    expect(alwaysAllowState({ commandGuard: { flags: ["remote-code-exec"] } })).toBe("hidden");
    expect(alwaysAllowState({ commandGuard: { flags: ["fs-destructive"] } })).toBe("hidden");
    expect(alwaysAllowState({ allowAlways: false })).toBe("disabled");
    expect(alwaysAllowState({ riskLevel: "high" })).toBe("enabled");
  });

  it("extracts scenario chips correctly", () => {
    const chips = scenarioChips(["deletion", "finance", "unknown_tag"]);
    expect(chips.length).toBe(2);
    expect(chips[0].key).toBe("deletion");
    expect(chips[0].label).toBe("删除");
    expect(chips[1].key).toBe("finance");
    expect(chips[1].label).toBe("支付");
  });

  it("handles handoff takeover", () => {
    expect(confirmVariant({ handoff: true })).toBe("takeover");
    expect(enterApproves({ handoff: true })).toBe(false);
    expect(confirmVariant({ handoff: false })).toBe("approval");
    expect(enterApproves({ handoff: false })).toBe(true);
  });

  it("checks scenario semantics presence", () => {
    expect(hasScenarioSemantics({})).toBe(false);
    expect(hasScenarioSemantics({ confirmReason: "敏感操作" })).toBe(true);
    expect(hasScenarioSemantics({ scenarioTags: ["deletion"] })).toBe(true);
  });
});
