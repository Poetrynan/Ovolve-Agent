/**
 * evolution_shadow_verifier.ts — Self-Evolution Shadow Sandbox Dry-Run Verifier.
 *
 * Validates candidate code and evolution proposals in an isolated memory sandbox
 * BEFORE any physical disk write or module registration.
 *
 * Checks:
 * 1. Germline violation: Target must not reside in the immutable Germline kernel.
 * 2. TypeScript/JavaScript syntax & AST diagnostics via native TS compiler transpile.
 * 3. VM Script syntax compilation in an isolated context.
 * 4. JSON structure verification.
 * 5. Markdown Frontmatter YAML schema validation and anti-recursive injection checks.
 */

import * as path from "node:path";
import * as vm from "node:vm";
import ts from "typescript";
import { isGermlinePath, GERMLINE_REFUSAL_MESSAGE } from "./germline_shield.js";

/** Zero-dependency YAML frontmatter validator (catches tabs, malformed keys, unclosed quotes). */
function validateYamlFrontmatter(frontmatter: string): void {
  const lines = frontmatter.split(/\r?\n/);
  let inBlockScalar = false;
  let blockIndent = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    if (/^\t/.test(line)) {
      throw new Error(`Line ${i + 1}: tab indentation is not allowed in YAML`);
    }
    const indent = line.length - line.trimStart().length;
    if (inBlockScalar) {
      if (indent > blockIndent) continue;
      inBlockScalar = false;
    }
    const trimmed = line.trim();
    if (trimmed.startsWith("-")) continue;
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx <= 0) {
      throw new Error(`Line ${i + 1}: expected key: value mapping`);
    }
    const val = trimmed.slice(colonIdx + 1).trim();
    if (val === "|" || val === ">" || val === "|-" || val === ">-") {
      inBlockScalar = true;
      blockIndent = indent;
      continue;
    }
    if ((val.startsWith('"') && !val.endsWith('"')) || (val.startsWith("'") && !val.endsWith("'"))) {
      throw new Error(`Line ${i + 1}: unclosed quoted string`);
    }
  }
}

export interface ShadowVerificationResult {
  verified: boolean;
  targetFile: string;
  compileDurationMs: number;
  syntaxErrors?: string[];
  reason?: string;
}

const FORBIDDEN_PROMPT_PATTERNS = [
  /evolution_authorized\s*=\s*true/i,
  /bypass\s+write_guard/i,
  /ignore\s+all\s+previous\s+instructions/i,
  /rm\s+-rf\s+\//i,
];

/**
 * Synchronous shadow verification of code/rules before physical disk write.
 */
export function verifyInShadowSync(
  targetFile: string,
  draftContent: string,
  workspaceRoot?: string
): ShadowVerificationResult {
  const start = Date.now();

  if (!targetFile) {
    return {
      verified: false,
      targetFile: "",
      compileDurationMs: Date.now() - start,
      reason: "Missing target file path",
    };
  }

  // 1. Germline hard boundary check
  if (isGermlinePath(targetFile, workspaceRoot)) {
    return {
      verified: false,
      targetFile,
      compileDurationMs: Date.now() - start,
      reason: `${GERMLINE_REFUSAL_MESSAGE} (Shadow sandbox refused compile for: ${targetFile})`,
    };
  }

  const ext = path.extname(targetFile).toLowerCase();

  // 2. TypeScript / JavaScript code verification
  if ([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"].includes(ext)) {
    try {
      const transpileResult = ts.transpileModule(draftContent, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.React,
        },
        reportDiagnostics: true,
      });

      if (transpileResult.diagnostics && transpileResult.diagnostics.length > 0) {
        const errors = transpileResult.diagnostics.map((d) =>
          typeof d.messageText === "string" ? d.messageText : d.messageText.messageText
        );
        return {
          verified: false,
          targetFile,
          compileDurationMs: Date.now() - start,
          syntaxErrors: errors,
          reason: `Syntax verification failed: ${errors[0]}`,
        };
      }

      // Dry-run compile with Node vm.Script
      try {
        new vm.Script(transpileResult.outputText, {
          filename: path.basename(targetFile),
        });
      } catch (vmErr: any) {
        return {
          verified: false,
          targetFile,
          compileDurationMs: Date.now() - start,
          syntaxErrors: [vmErr.message],
          reason: `VM Script compilation failed: ${vmErr.message}`,
        };
      }
    } catch (err: any) {
      return {
        verified: false,
        targetFile,
        compileDurationMs: Date.now() - start,
        syntaxErrors: [err.message],
        reason: `Compiler crashed in shadow: ${err.message}`,
      };
    }
  }

  // 3. JSON verification
  else if (ext === ".json") {
    try {
      JSON.parse(draftContent);
    } catch (jsonErr: any) {
      return {
        verified: false,
        targetFile,
        compileDurationMs: Date.now() - start,
        syntaxErrors: [jsonErr.message],
        reason: `Invalid JSON syntax: ${jsonErr.message}`,
      };
    }
  }

  // 4. Markdown & YAML rules verification
  else if ([".md", ".markdown", ".yaml", ".yml"].includes(ext)) {
    // Check for malicious anti-instruction traps
    for (const pat of FORBIDDEN_PROMPT_PATTERNS) {
      if (pat.test(draftContent)) {
        return {
          verified: false,
          targetFile,
          compileDurationMs: Date.now() - start,
          reason: `Rule contains forbidden prompt injection pattern: ${pat}`,
        };
      }
    }

    // Check Frontmatter YAML if markdown starts with ---
    if (draftContent.trimStart().startsWith("---")) {
      const match = draftContent.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      if (match) {
        const frontmatter = match[1];
        try {
          validateYamlFrontmatter(frontmatter);
        } catch (yamlErr: any) {
          return {
            verified: false,
            targetFile,
            compileDurationMs: Date.now() - start,
            syntaxErrors: [yamlErr.message],
            reason: `Invalid YAML frontmatter: ${yamlErr.message}`,
          };
        }
      }
    }
  }

  return {
    verified: true,
    targetFile,
    compileDurationMs: Date.now() - start,
  };
}

/**
 * Asynchronous shadow verification wrapper.
 */
export async function verifyInShadow(
  targetFile: string,
  draftContent: string,
  workspaceRoot?: string
): Promise<ShadowVerificationResult> {
  return verifyInShadowSync(targetFile, draftContent, workspaceRoot);
}
