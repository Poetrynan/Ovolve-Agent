/**
 * orchestration_advisory.ts — 编排判据前置检查：这次委派值不值得拆子代理。
 *
 * ## 解决什么
 *
 * `task` 工具是父代理的免费玩具——想拆就拆。但每次拆都有真实成本：子代理上下文
 * 隔离意味着父代理要为"转译任务上下文"付 token，结果回传有截断，编排判据不清时
 * 拆出来的子代理经常在做一次 `read_file` 就能解决的事。本模块把"该不该编排"从
 * 模型直觉变成**显式判据打分**：六条启用判据（fan-out/数据依赖/条件分支/循环/
 * 聚合/验证门）+ 生成型单任务的禁用判据。
 *
 * ## 定位：advisory，不是 gate
 *
 * **只记录、不拦截**——判据信号来自任务文本的机械启发式，误判率不可控；把
 * advisory 升级成 gate 等于用启发式否决模型的调度权。产出三部分：
 * 1. `assess_batch()` 的结构化结论（批结果首行挂 `orchestrationAdvisory`）；
 * 2. `consider_direct` 时给父代理的邮箱留一句备忘（复盘时可见）；
 * 3. 长期积累后，这些记录就是"判据准不准"的校准数据集。
 *
 * 判据设计对齐行业共识的六形态：fan-out（同构并行）、数据依赖（前序输出是后序
 * 入参）、条件分支（下一步取决于上一步结果）、循环（同逻辑处理列表）、聚合
 * （多源合并去重）、验证门（产物产出后先验证再上报）。至少两条同时成立，编排
 * 才是正收益。
 */

export class Advisory {
  /**
   * 一次编排评估的完整产物。verdict 三值：
   *
   * proceed          判据支持编排（≥2 条成立，或显式多任务 fan-out）
   * consider_direct  单任务且几乎无编排形态——一次直调可能更便宜
   * neutral          信号不足，不置可否
   */
  verdict: string;
  score: number;
  criteria: Record<string, boolean>;
  note: string;

  constructor(
    verdict: string,
    score: number = 0,
    criteria: Record<string, boolean> = {},
    note: string = "",
  ) {
    this.verdict = verdict;
    this.score = score;
    this.criteria = criteria;
    this.note = note;
  }

  to_dict(): Record<string, unknown> {
    return {
      verdict: this.verdict,
      score: this.score,
      criteria: { ...this.criteria },
      note: this.note,
    };
  }
}

// 启用判据的文本信号（中英双语；机械启发式，宁可迟钝不可神经过敏）
const _RE_DATA_DEP = new RegExp(
  "(基于|根据.{0,6}(上|前一步|另一个|其他)|依赖|depends on|using the " +
    "(output|result|findings)|previous (sub-?task|agent)'?s?)",
  "i",
);
const _RE_BRANCH = new RegExp(
  "(如果|否则|取决于|(?:depending|based) on (?:the )?result|\\bif .{0,24}\\bthen\\b)",
  "i",
);
const _RE_LOOP = new RegExp(
  "(每个|逐个|遍历|所有文件|批量|for each|one by one|every \\w+)",
  "i",
);
const _RE_AGG = new RegExp(
  "(汇总|合并|综合|去重|聚合|汇总所有|aggregate|merge .{0,12}results|dedup|consolidat)",
  "i",
);
const _RE_VERIFY = new RegExp(
  "(验证|校验|复查|确认.{0,8}(正确|完整|通过)|verify|make sure|ensure that|sanity[- ]check)",
  "i",
);

// 生成型单任务的禁用信号：瓶颈是"写"而不是"查"
const _RE_GENERATION = new RegExp(
  "(写|起草|翻译|润色|总结.{0,6}(文章|报告)|draft|write (a|an|the)|translat|proofread)",
  "i",
);

const _MIN_FANOUT = 3; // 同构任务数达到此值才算真 fan-out；2 个的编排开销常大于收益

export function assess_batch(tasks: Record<string, any>[]): Advisory {
  /**
   * 对一批 task 规格（subagent_type/prompt/label 键）做编排判据评估。
   *
   * 纯函数；畸形输入 → neutral 空判据。不抛异常——advisory 失效的最坏结果
   * 是回到"没有 advisory"，不能反过来拖垮 spawn。
   */
  try {
    const specs = (tasks || []).filter(
      (t) => t !== null && typeof t === "object" && !Array.isArray(t),
    );
    if (!specs.length) {
      return new Advisory("neutral");
    }
    const prompts = specs.map((t) => String((t["prompt"] ?? null) || ""));
    const joined = prompts.join("\n").toLowerCase();

    const type_set = new Set(
      specs.map((t) => String((t["subagent_type"] ?? null) || "")),
    );
    const criteria: Record<string, boolean> = {
      fan_out:
        specs.length >= _MIN_FANOUT || (specs.length === 2 && type_set.size === 1),
      data_dependency: Boolean(_RE_DATA_DEP.test(joined)),
      conditional_branch: Boolean(_RE_BRANCH.test(joined)),
      loop: Boolean(_RE_LOOP.test(joined)),
      aggregation: Boolean(_RE_AGG.test(joined)),
      validation_gate: Boolean(_RE_VERIFY.test(joined)),
    };

    const score = Object.values(criteria).filter((v) => v).length;

    if (score >= 2 || criteria["fan_out"]) {
      return new Advisory(
        "proceed",
        score,
        criteria,
        `编排判据 ${score}/6 成立，fan-out=${criteria["fan_out"]}——拆分有正收益`,
      );
    }

    // 单任务 + 生成型 + 无编排形态 → 直调更便宜
    if (specs.length === 1 && score === 0 && _RE_GENERATION.test(joined)) {
      return new Advisory(
        "consider_direct",
        score,
        criteria,
        "单任务、无编排形态、瓶颈在生成——考虑父代理直调而非委派",
      );
    }

    return new Advisory("neutral", score, criteria);
  } catch {
    return new Advisory("neutral");
  }
}

/** consider_direct 时给父代理邮箱的一句话备忘（advisory 不打扰回合）。 */
export function parent_note(advisory: Advisory): string {
  if (advisory.verdict !== "consider_direct") {
    return "";
  }
  return `[orchestration-advisory] ${advisory.note}`;
}
