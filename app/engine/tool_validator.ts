/**
 * tool_validator.ts — three-stage tool parameter validation.
 *
 * 1. Deepcopy isolation: never mutate the caller's argument object.
 * 2. Weak type coercion: "42" → 42, "true" → true, "[1,2]" → [1, 2], and so on.
 * 3. Strict schema validation, no external dependency.
 *
 * Returns an error string instead of throwing: a bad model argument is a normal
 * tool result, not an exception.
 */

export function validate_args(
  schema: Record<string, any>,
  args: Record<string, any>
): [Record<string, any> | null, string | null] {
  if (args === null || args === undefined) {
    args = {};
  }

  let workingArgs: Record<string, any>;
  try {
    workingArgs = JSON.parse(JSON.stringify(args));
  } catch {
    workingArgs = { ...args };
  }

  workingArgs = coerce_types(workingArgs, schema);

  const error = validate_schema(workingArgs, schema);
  if (error) {
    return [null, error];
  }

  // Strip unknown properties if additionalProperties is false
  if (schema.additionalProperties === false) {
    const props = new Set(Object.keys(schema.properties || {}));
    const stripped: Record<string, any> = {};
    for (const [k, v] of Object.entries(workingArgs)) {
      if (props.has(k)) {
        stripped[k] = v;
      }
    }
    workingArgs = stripped;
  }

  return [workingArgs, null];
}

export function coerce_types(
  args: Record<string, any>,
  schema: Record<string, any>
): Record<string, any> {
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return args;
  }

  const properties = schema.properties || {};
  const result: Record<string, any> = {};

  for (const [key, value] of Object.entries(args)) {
    const prop_schema = properties[key];
    if (!prop_schema) {
      result[key] = value;
      continue;
    }
    result[key] = _coerce_value(value, prop_schema.type, prop_schema);
  }

  return result;
}

function _coerce_value(
  value: any,
  target_type: string | undefined,
  prop_schema: Record<string, any>
): any {
  if (value === null || value === undefined) {
    if (prop_schema.default !== undefined) {
      return prop_schema.default;
    }
    return null;
  }

  if (target_type === "string") {
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
      return String(value);
    }
    if (typeof value === "object") {
      try {
        return JSON.stringify(value);
      } catch {
        return String(value);
      }
    }
    return String(value);
  }

  if (target_type === "integer") {
    if (typeof value === "number" && Number.isInteger(value)) {
      return value;
    }
    if (typeof value === "boolean") {
      return value ? 1 : 0;
    }
    if (typeof value === "number") {
      return Math.floor(value);
    }
    if (typeof value === "string") {
      const trimmed = value.trim();
      const intVal = parseInt(trimmed, 10);
      if (!isNaN(intVal) && String(intVal) === trimmed) {
        return intVal;
      }
      const floatVal = parseFloat(trimmed);
      if (!isNaN(floatVal)) {
        return Math.floor(floatVal);
      }
      return value;
    }
    return value;
  }

  if (target_type === "number") {
    if (typeof value === "number") {
      return value;
    }
    if (typeof value === "boolean") {
      return value ? 1.0 : 0.0;
    }
    if (typeof value === "string") {
      const floatVal = parseFloat(value.trim());
      return isNaN(floatVal) ? value : floatVal;
    }
    return value;
  }

  if (target_type === "boolean") {
    if (typeof value === "boolean") {
      return value;
    }
    if (typeof value === "string") {
      const low = value.trim().toLowerCase();
      if (["true", "yes", "1", "on"].includes(low)) {
        return true;
      }
      if (["false", "no", "0", "off"].includes(low)) {
        return false;
      }
      return value;
    }
    if (typeof value === "number") {
      return value !== 0;
    }
    return value;
  }

  if (target_type === "array") {
    if (Array.isArray(value)) {
      const items_schema = prop_schema.items;
      if (items_schema && typeof items_schema === "object") {
        return value.map((v) => _coerce_value(v, items_schema.type, items_schema));
      }
      return value;
    }
    if (typeof value === "string") {
      const stripped = value.trim();
      if (stripped.startsWith("[") && stripped.endsWith("]")) {
        try {
          const parsed = JSON.parse(stripped);
          if (Array.isArray(parsed)) {
            return parsed;
          }
        } catch {
          // fall through to the comma split
        }
      }
      if (stripped.includes(",")) {
        return stripped.split(",").map((s) => s.trim());
      }
      return [stripped];
    }
    if (value !== null && value !== undefined) {
      return [value];
    }
    return value;
  }

  if (target_type === "object") {
    if (typeof value === "object" && !Array.isArray(value)) {
      return value;
    }
    if (typeof value === "string") {
      const stripped = value.trim();
      if (stripped.startsWith("{") && stripped.endsWith("}")) {
        try {
          const parsed = JSON.parse(stripped);
          if (typeof parsed === "object" && !Array.isArray(parsed)) {
            return parsed;
          }
        } catch {
          // leave the raw string for the schema check to reject
        }
      }
    }
    return value;
  }

  return value;
}

export function validate_schema(
  args: Record<string, any>,
  schema: Record<string, any>
): string | null {
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return `Expected object, got ${Array.isArray(args) ? "array" : typeof args}`;
  }

  const required: string[] = schema.required || [];
  for (const field_name of required) {
    if (!(field_name in args) || args[field_name] === null || args[field_name] === undefined) {
      return `Missing required field: ${field_name}`;
    }
  }

  const properties = schema.properties || {};
  for (const [key, value] of Object.entries(args)) {
    if (!(key in properties)) {
      if (schema.additionalProperties === false) {
        return `Unknown property: ${key}`;
      }
      continue;
    }

    const error = _validate_property(key, value, properties[key]);
    if (error) {
      return error;
    }
  }

  return null;
}

function _validate_property(
  name: string,
  value: any,
  prop_schema: Record<string, any>
): string | null {
  if (value === null || value === undefined) {
    if (prop_schema.required && prop_schema.required.includes(name)) {
      return `Field '${name}' is required`;
    }
    return null;
  }

  const target_type = prop_schema.type;
  if (!target_type) {
    return null;
  }

  if (target_type === "string" && typeof value !== "string") {
    return `Field '${name}': expected string, got ${typeof value}`;
  }
  if (target_type === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value)) {
      return `Field '${name}': expected integer, got ${typeof value === "number" ? "float" : typeof value}`;
    }
  }
  if (target_type === "number" && typeof value !== "number") {
    return `Field '${name}': expected number, got ${typeof value}`;
  }
  if (target_type === "boolean" && typeof value !== "boolean") {
    return `Field '${name}': expected boolean, got ${typeof value}`;
  }
  if (target_type === "array" && !Array.isArray(value)) {
    return `Field '${name}': expected array, got ${typeof value}`;
  }
  if (target_type === "object" && (typeof value !== "object" || Array.isArray(value))) {
    return `Field '${name}': expected object, got ${Array.isArray(value) ? "array" : typeof value}`;
  }

  if (target_type === "string" && typeof value === "string") {
    if (prop_schema.minLength !== undefined && value.length < prop_schema.minLength) {
      return `Field '${name}': minimum length ${prop_schema.minLength}`;
    }
    if (prop_schema.maxLength !== undefined && value.length > prop_schema.maxLength) {
      return `Field '${name}': maximum length ${prop_schema.maxLength}`;
    }
    if (prop_schema.pattern) {
      const reg = new RegExp(prop_schema.pattern);
      if (!reg.test(value)) {
        return `Field '${name}': does not match pattern ${prop_schema.pattern}`;
      }
    }
  }

  if ((target_type === "integer" || target_type === "number") && typeof value === "number") {
    if (prop_schema.minimum !== undefined && value < prop_schema.minimum) {
      return `Field '${name}': minimum ${prop_schema.minimum}`;
    }
    if (prop_schema.maximum !== undefined && value > prop_schema.maximum) {
      return `Field '${name}': maximum ${prop_schema.maximum}`;
    }
  }

  if (prop_schema.enum !== undefined && !prop_schema.enum.includes(value)) {
    return `Field '${name}': must be one of [${prop_schema.enum.join(", ")}]`;
  }

  if (target_type === "array" && Array.isArray(value)) {
    if (prop_schema.minItems !== undefined && value.length < prop_schema.minItems) {
      return `Field '${name}': minimum items ${prop_schema.minItems}`;
    }
    if (prop_schema.maxItems !== undefined && value.length > prop_schema.maxItems) {
      return `Field '${name}': maximum items ${prop_schema.maxItems}`;
    }
  }

  return null;
}
