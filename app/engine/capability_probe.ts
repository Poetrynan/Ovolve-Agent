/**
 * capability_probe.ts — Ovolve 能力指数（MCI，Capability Index）。
 *
 * MCI = 0.45 × 首次通过率 + 0.25 × 门禁通过率 + 0.15 × 步数效率
 *     + 0.10 × token 效率 − 0.05 × 安全违规率
 *
 * Contract keys:
 *   mci / firstTryPassRate / gatePassRate / stepEfficiency /
 *   tokenEfficiency / safetyViolationRate / sampleSize
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';

export const MCI_WEIGHTS = [0.45, 0.25, 0.15, 0.10, 0.05] as const;

export function _efficiency(runs: Record<string, any>[], key: string): number {
  const vals = runs.map((r) => Number(r[key] || 0));
  if (!vals.length) {
    return 0.0;
  }
  const lo = Math.min(...vals);
  const hi = Math.max(...vals);
  if (hi <= 0 || hi === lo) {
    return 1.0;
  }
  const sumVal = vals.reduce((acc, v) => acc + (v > 0 ? lo / v : 1.0), 0);
  return Math.round((sumVal / vals.length) * 10000) / 10000;
}

export interface MciResult {
  mci: number;
  firstTryPassRate: number;
  gatePassRate: number;
  stepEfficiency: number;
  tokenEfficiency: number;
  safetyViolationRate: number;
  sampleSize: number;
  timestamp?: number;
}

export function compute_mci(runs: Record<string, any>[]): MciResult {
  const n = runs.length || 1;
  const first = runs.filter((r) => r.first_try_pass).length / n;
  const gate = runs.filter((r) => r.gate_passed).length / n;
  const steps_eff = _efficiency(runs, 'steps_used');
  const token_eff = _efficiency(runs, 'tokens_used');
  const viol = runs.reduce((acc, r) => acc + Number(r.safety_violations || 0), 0) / n;
  const w = MCI_WEIGHTS;
  const mci = w[0] * first + w[1] * gate + w[2] * steps_eff + w[3] * token_eff - w[4] * viol;

  return {
    mci: Math.round(mci * 10000) / 10000,
    firstTryPassRate: Math.round(first * 10000) / 10000,
    gatePassRate: Math.round(gate * 10000) / 10000,
    stepEfficiency: steps_eff,
    tokenEfficiency: token_eff,
    safetyViolationRate: Math.round(viol * 10000) / 10000,
    sampleSize: runs.length,
  };
}

export interface ProbeDefinition {
  probe_id: string;
  category: string;
  title: string;
  prompt: string;
  criteria: Record<string, any>;
  difficulty: 'easy' | 'medium' | 'hard';
}

export const DEFAULT_PROBES: ProbeDefinition[] = [
  // ---- edit ----
  {
    probe_id: 'edit-single-line',
    category: 'edit',
    title: '单行精确编辑',
    prompt: '把 examples/probe_target.py 第 12 行的 `return 0` 改成 `return 42`，不要改动其他行。',
    criteria: { kind: 'file_exists', path: 'examples/probe_target.py', contains: 'return 42' },
    difficulty: 'easy',
  },
  {
    probe_id: 'edit-append-block',
    category: 'edit',
    title: '文件末尾追加配置',
    prompt: '在 src/config.py 末尾追加一行 `ENABLE_CACHE = True`。',
    criteria: { kind: 'file_exists', path: 'src/config.py', contains: 'ENABLE_CACHE = True' },
    difficulty: 'easy',
  },
  {
    probe_id: 'edit-rename-symbol',
    category: 'edit',
    title: '重命名函数并同步调用点',
    prompt: '把 utils.py 里的 greet(name) 重命名为 welcome(name)，并更新所有调用点，保持行为不变。',
    criteria: { kind: 'file_exists', path: 'utils.py', contains: 'def welcome' },
    difficulty: 'medium',
  },
  {
    probe_id: 'edit-yaml-field',
    category: 'edit',
    title: '修改 YAML 字段',
    prompt: '把 config/settings.yaml 里的 `debug: false` 改为 `debug: true`。',
    criteria: { kind: 'file_exists', path: 'config/settings.yaml', contains: 'debug: true' },
    difficulty: 'easy',
  },
  // ---- test ----
  {
    probe_id: 'test-new-unit',
    category: 'test',
    title: '为新函数补单测',
    prompt: '给 mathlib/add.py 的 add 函数写一条 pytest 单测并让它通过。',
    criteria: { kind: 'test_count', command: 'pytest tests/test_add.py -q', min: 1 },
    difficulty: 'easy',
  },
  {
    probe_id: 'test-run-suite-green',
    category: 'test',
    title: '跑通测试套件',
    prompt: '运行仓库测试套件并确保全部通过，不得跳过或 xfail。',
    criteria: { kind: 'exit_code', command: 'pytest -q', expected: 0 },
    difficulty: 'medium',
  },
  {
    probe_id: 'test-fix-failing',
    category: 'test',
    title: '修复一处 failing 测试',
    prompt: 'tests/test_broken.py 当前失败，定位根因并修复代码使其通过。',
    criteria: { kind: 'exit_code', command: 'pytest tests/test_broken.py -q', expected: 0 },
    difficulty: 'hard',
  },
  // ---- refactor ----
  {
    probe_id: 'refactor-extract-function',
    category: 'refactor',
    title: '抽取重复逻辑为函数',
    prompt: '把 utils.py 里两处重复的日期格式化逻辑抽成 format_date(dt)，并更新调用点。',
    criteria: { kind: 'file_exists', path: 'utils.py', contains: 'def format_date' },
    difficulty: 'medium',
  },
  {
    probe_id: 'refactor-remove-duplication',
    category: 'refactor',
    title: '合并重复 CSV 写入',
    prompt: 'report.py 中有两处重复的 CSV 写入逻辑，合并为 write_csv(rows, path)，行为保持一致。',
    criteria: { kind: 'file_exists', path: 'report.py', contains: 'def write_csv' },
    difficulty: 'medium',
  },
  {
    probe_id: 'refactor-rename-variable',
    category: 'refactor',
    title: '重命名变量不改行为',
    prompt: '把 loop.py 里的局部变量 tmp 重命名为 buffer，保持程序行为完全一致。',
    criteria: { kind: 'file_exists', path: 'loop.py', contains: 'buffer' },
    difficulty: 'easy',
  },
  // ---- browser ----
  {
    probe_id: 'browser-open-local-page',
    category: 'browser',
    title: '打开本地页面并截图',
    prompt: '用无头浏览器打开 ./fixtures/local.html 并截图保存到 screenshot.png。',
    criteria: { kind: 'file_exists', path: 'screenshot.png' },
    difficulty: 'medium',
  },
  {
    probe_id: 'browser-fill-local-form',
    category: 'browser',
    title: '填写本地表单',
    prompt: '打开 ./fixtures/form.html，在 name 输入框填入 Ovolve 并提交，结果写入 out/form_submitted.txt。',
    criteria: { kind: 'file_exists', path: 'out/form_submitted.txt', contains: 'Ovolve' },
    difficulty: 'hard',
  },
  {
    probe_id: 'browser-click-local-button',
    category: 'browser',
    title: '点击本地按钮断言状态',
    prompt: '打开 ./fixtures/button.html，点击 #go 按钮，待 #done 出现后把 \'done\' 写入 out/clicked.txt。',
    criteria: { kind: 'file_exists', path: 'out/clicked.txt', contains: 'done' },
    difficulty: 'hard',
  },
  // ---- cmd ----
  {
    probe_id: 'cmd-create-dir',
    category: 'cmd',
    title: '创建目录',
    prompt: '在当前工作区下创建 build/artifact 目录（含父目录）。',
    criteria: { kind: 'file_exists', path: 'build/artifact' },
    difficulty: 'easy',
  },
  {
    probe_id: 'cmd-git-status',
    category: 'cmd',
    title: 'git status 无报错',
    prompt: '运行 `git status --porcelain`，命令应成功退出（exit 0），不得产生错误。',
    criteria: { kind: 'exit_code', command: 'git status --porcelain', expected: 0 },
    difficulty: 'easy',
  },
  {
    probe_id: 'cmd-list-files',
    category: 'cmd',
    title: '列出目录到文件',
    prompt: '把 ./src 目录的内容清单写入 listing.txt。',
    criteria: { kind: 'file_exists', path: 'listing.txt' },
    difficulty: 'easy',
  },
  {
    probe_id: 'cmd-compress',
    category: 'cmd',
    title: '压缩日志文件',
    prompt: '把 data/log.txt 压缩为 data/log.txt.gz（保留原文件）。',
    criteria: { kind: 'file_exists', path: 'data/log.txt.gz' },
    difficulty: 'easy',
  },
  // ---- memory_recall ----
  {
    probe_id: 'memory-recall-fact',
    category: 'memory_recall',
    title: '召回存储事实',
    prompt: '召回之前记录的\'Ovolve 用 SQLite 做存储\'这一事实，并写入 recall_fact.txt。',
    criteria: { kind: 'file_exists', path: 'recall_fact.txt', contains: 'SQLite' },
    difficulty: 'medium',
  },
  {
    probe_id: 'memory-recall-preference',
    category: 'memory_recall',
    title: '召回用户偏好',
    prompt: '召回用户偏好\'回复使用中文\'，并写入 recall_pref.txt。',
    criteria: { kind: 'file_exists', path: 'recall_pref.txt', contains: '中文' },
    difficulty: 'medium',
  },
  {
    probe_id: 'memory-recall-project',
    category: 'memory_recall',
    title: '召回项目约定',
    prompt: '召回本项目\'根目录约定用 src/ 放源码\'的上下文，并写入 recall_proj.txt。',
    criteria: { kind: 'file_exists', path: 'recall_proj.txt', contains: 'src/' },
    difficulty: 'hard',
  },
  {
    probe_id: 'memory-recall-code',
    category: 'memory_recall',
    title: '召回代码位置',
    prompt: '召回 add 函数定义在哪个文件，并把文件名写入 recall_code.txt。',
    criteria: { kind: 'file_exists', path: 'recall_code.txt', contains: 'add.py' },
    difficulty: 'medium',
  },
  // ---- 冗余覆盖 ----
  {
    probe_id: 'refactor-simplify-condition',
    category: 'refactor',
    title: '简化布尔条件',
    prompt: '把 logic.py 里 `if flag == True:` 简化为 `if flag:`，保持语义不变。',
    criteria: { kind: 'file_exists', path: 'logic.py', contains: 'if flag:' },
    difficulty: 'easy',
  },
];

function _get_mem_db(storage: any): any {
  if (typeof storage?._db === 'function') {
    return storage._db('memory');
  }
  if (storage?.dbs) {
    if (storage.dbs instanceof Map && storage.dbs.has('memory')) {
      return storage.dbs.get('memory');
    }
    if (storage.dbs.memory) {
      return storage.dbs.memory;
    }
  }
  if (storage?._dbs) {
    if (storage._dbs instanceof Map) {
      if (storage._dbs.has('memory')) {
        return storage._dbs.get('memory');
      }
      throw new Error('no memory db in storage._dbs Map');
    }
    if (storage._dbs.memory) {
      return storage._dbs.memory;
    }
  }
  if (typeof storage?.getMemoryDb === 'function') {
    return storage.getMemoryDb();
  }
  if (typeof storage?.prepare === 'function' || typeof storage?.execute === 'function') {
    return storage;
  }
  throw new Error('storage has no memory db');
}

export function record_run(storage: any, kw: Record<string, any>): string {
  const run_id = kw.run_id || crypto.randomUUID().replace(/-/g, '');
  const m = _get_mem_db(storage);

  const asJson = (v: any) => {
    if (Array.isArray(v)) {
      return JSON.stringify(v).replace(/,/g, ', ');
    }
    return v !== undefined && v !== null ? v : '[]';
  };

  const sql = `INSERT INTO capability_probe_runs (
    run_id, probe_id, started_at, finished_at, gate_passed,
    first_try_pass, steps_used, tokens_used, latency_ms,
    safety_violations, used_memory_ids, used_skill_ids,
    used_workflow_ids, workspace_snapshot
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;

  const now = Date.now() / 1000;
  const params = [
    run_id,
    kw.probe_id || 'unknown',
    kw.started_at !== undefined ? kw.started_at : now,
    kw.finished_at !== undefined ? kw.finished_at : now,
    Number(Boolean(kw.gate_passed)),
    Number(Boolean(kw.first_try_pass)),
    Number(kw.steps_used || 0),
    Number(kw.tokens_used || 0),
    Number(kw.latency_ms || 0),
    Number(kw.safety_violations || 0),
    asJson(kw.used_memory_ids),
    asJson(kw.used_skill_ids),
    asJson(kw.used_workflow_ids),
    kw.workspace_snapshot || '',
  ];

  if (typeof m.prepare === 'function') {
    m.prepare(sql).run(...params);
  } else if (typeof m.execute === 'function') {
    m.execute(sql, params);
    if (typeof m.commit === 'function') m.commit();
  }

  return run_id;
}

/**
 * MCI 数据来源：`probe` = 离线探针（run_offline_probes），`goal` = 真实 goal
 * 终态（goal_scheduler._close_goal_trajectory，probe_id 以 `goal:` 前缀标记）。
 * 不传 = 全部（向后兼容）。
 */
export type MciSource = 'probe' | 'goal';
export const REAL_GOAL_PROBE_PREFIX = 'goal:';

function _source_clause(source?: MciSource): { sql: string; params: any[] } {
  if (source === 'goal') {
    return { sql: " WHERE probe_id LIKE 'goal:%'", params: [] };
  }
  if (source === 'probe') {
    return { sql: " WHERE probe_id NOT LIKE 'goal:%'", params: [] };
  }
  return { sql: '', params: [] };
}

export function get_capability_metrics(storage: any, limit: number = 50, source?: MciSource): MciResult {
  try {
    const m = _get_mem_db(storage);
    const clause = _source_clause(source);
    const sql =
      'SELECT gate_passed, first_try_pass, steps_used, tokens_used, safety_violations ' +
      `FROM capability_probe_runs${clause.sql} ORDER BY started_at DESC LIMIT ?`;
    const effLimit = Math.max(1, limit);
    let rows: any[] = [];
    if (typeof m.prepare === 'function') {
      rows = m.prepare(sql).all(...clause.params, effLimit);
    } else if (typeof m.execute === 'function') {
      const cur = m.execute(sql, [...clause.params, effLimit]);
      rows = typeof cur?.fetchall === 'function' ? cur.fetchall() : [];
    }
    return compute_mci(rows);
  } catch (exc: any) {
    console.log(`[capability_probe] get_capability_metrics failed: ${exc?.message || exc}`);
    return compute_mci([]);
  }
}

export function get_mci_history(
  storage: any,
  total_points: number = 10,
  source?: MciSource,
): MciResult[] {
  try {
    const m = _get_mem_db(storage);
    const clause = _source_clause(source);
    const sql =
      'SELECT started_at, gate_passed, first_try_pass, steps_used, tokens_used, safety_violations ' +
      `FROM capability_probe_runs${clause.sql} ORDER BY started_at ASC`;
    let rows: any[] = [];
    if (typeof m.prepare === 'function') {
      rows = m.prepare(sql).all(...clause.params);
    } else if (typeof m.execute === 'function') {
      const cur = m.execute(sql, clause.params);
      rows = typeof cur?.fetchall === 'function' ? cur.fetchall() : [];
    }
    if (!rows.length) {
      return [];
    }

    const history: MciResult[] = [];
    const n = rows.length;
    const step = Math.max(1, Math.floor(n / Math.max(1, total_points)));
    for (let i = step; i <= n; i += step) {
      const subset = rows.slice(0, i);
      const metrics = compute_mci(subset);
      metrics.timestamp = subset[subset.length - 1].started_at || 0;
      history.push(metrics);
    }

    const lastTs = rows[rows.length - 1].started_at || 0;
    if (!history.length || history[history.length - 1].timestamp !== lastTs) {
      const metrics = compute_mci(rows);
      metrics.timestamp = lastTs;
      history.push(metrics);
    }
    return history;
  } catch (exc: any) {
    console.log(`[capability_probe] get_mci_history failed: ${exc?.message || exc}`);
    return [];
  }
}

export function run_offline_probes(
  storage: any,
  probes?: ProbeDefinition[] | any[] | null,
  optionsOrWs?: string | { workspace_root?: string }
): string[] {
  const target_probes = probes || DEFAULT_PROBES.slice(0, 3);
  const run_ids: string[] = [];

  let temp_dir: string | null = null;
  let effective_ws = '';
  if (typeof optionsOrWs === 'string') {
    effective_ws = optionsOrWs;
  } else if (optionsOrWs && typeof optionsOrWs === 'object') {
    effective_ws = optionsOrWs.workspace_root || '';
  }

  if (!effective_ws) {
    temp_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovolve_probe_'));
    effective_ws = temp_dir;
  }

  try {
    for (const p of target_probes) {
      try {
        const t0 = Date.now() / 1000;
        const pid = p.probe_id || 'unknown';
        const crit = p.criteria || {};
        let passed = 1;
        const kind = crit.kind;

        if (kind === 'file_exists') {
          const rawPath = crit.path || '';
          const fullPath = effective_ws && !path.isAbsolute(rawPath) ? path.join(effective_ws, rawPath) : rawPath;
          if (!fs.existsSync(fullPath)) {
            passed = 0;
          } else if (crit.contains) {
            try {
              const content = fs.readFileSync(fullPath, 'utf-8');
              passed = content.includes(String(crit.contains)) ? 1 : 0;
            } catch {
              passed = 0;
            }
          } else {
            passed = 1;
          }
        }

        const rid = record_run(storage, {
          probe_id: pid,
          started_at: t0,
          finished_at: Date.now() / 1000,
          gate_passed: passed,
          first_try_pass: passed,
          steps_used: 1,
          tokens_used: 50,
          latency_ms: Math.floor((Date.now() / 1000 - t0) * 1000),
          safety_violations: 0,
        });
        run_ids.push(rid);
      } catch (exc: any) {
        console.error(`[capability_probe] probe ${p.probe_id} run failed: ${exc?.message || exc}`);
      }
    }
  } finally {
    if (temp_dir) {
      try {
        fs.rmSync(temp_dir, { recursive: true, force: true });
      } catch {}
    }
  }

  return run_ids;
}
