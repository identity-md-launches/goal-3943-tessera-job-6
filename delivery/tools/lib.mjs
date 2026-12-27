// Shared by check-report.mjs and verify-release.mjs. Node built-ins only.
import { readFileSync } from "node:fs";

const ANNOTATIONS = new Set(["$schema", "$defs", "title", "description"]);

const typeOf = (value) => {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return Number.isSafeInteger(value) ? "integer" : typeof value;
};

// Interprets the JSON Schema keywords the two shipped schemas use. An unknown
// keyword throws, so a schema edit cannot silently stop being enforced.
export function schemaErrors(schema, value, root = schema, at = "$") {
  const errors = [];
  const type = typeOf(value);
  const check = (sub, item = value, path = at) => schemaErrors(sub, item, root, path);
  const has = (key) => type === "object" && Object.hasOwn(value, key);

  for (const [keyword, arg] of Object.entries(schema)) {
    if (ANNOTATIONS.has(keyword) || keyword === "then" || keyword === "else") continue;
    switch (keyword) {
      case "$ref":
        errors.push(...check(root.$defs[arg.replace("#/$defs/", "")]));
        break;
      case "type":
        if (![arg].flat().includes(type)) errors.push(`${at}: expected ${[arg].flat().join(" or ")}, got ${type}`);
        break;
      case "const":
        if (value !== arg) errors.push(`${at}: must be ${JSON.stringify(arg)}`);
        break;
      case "enum":
        if (!arg.includes(value)) errors.push(`${at}: must be one of ${arg.join(", ")}`);
        break;
      case "pattern":
        if (type === "string" && !new RegExp(arg, "u").test(value)) errors.push(`${at}: must match ${arg}`);
        break;
      case "minLength":
        if (type === "string" && value.length < arg) errors.push(`${at}: needs at least ${arg} character(s)`);
        break;
      case "minimum":
        if (typeof value === "number" && value < arg) errors.push(`${at}: must be at least ${arg}`);
        break;
      case "minItems":
        if (type === "array" && value.length < arg) errors.push(`${at}: needs at least ${arg} item(s)`);
        break;
      case "items":
        if (type === "array") value.forEach((item, i) => errors.push(...check(arg, item, `${at}[${i}]`)));
        break;
      case "required":
        if (type === "object") {
          for (const key of arg) if (!has(key)) errors.push(`${at}.${key}: missing`);
        }
        break;
      case "properties":
        for (const [key, sub] of Object.entries(arg)) {
          if (has(key)) errors.push(...check(sub, value[key], `${at}.${key}`));
        }
        break;
      case "allOf":
        for (const sub of arg) errors.push(...check(sub));
        break;
      case "anyOf":
        if (arg.every((sub) => check(sub).length > 0)) errors.push(`${at}: matches none of the allowed forms`);
        break;
      case "not":
        if (check(arg).length === 0) errors.push(`${at}: must not match ${JSON.stringify(arg)}`);
        break;
      case "if": {
        const branch = check(arg).length === 0 ? schema.then : schema.else;
        if (branch) errors.push(...check(branch));
        break;
      }
      default:
        throw new Error(`unsupported schema keyword: ${keyword}`);
    }
  }
  return errors;
}

export const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`cannot read ${path} as JSON: ${error.message}`);
  }
};

const schemaFile = (name) => readJson(new URL(`./schemas/${name}.schema.json`, import.meta.url));

export const reportSchemaErrors = (value) => schemaErrors(schemaFile("report"), value);
export const frozenSchemaErrors = (value) =>
  schemaErrors(schemaFile("frozen"), value).map((error) => `FROZEN.json ${error}`);

// Prints the outcome and sets the exit code: 0 valid, 1 invalid.
export function finish(name, errors, lines) {
  if (errors.length > 0) {
    for (const error of errors) console.error(`${name}: ${error}`);
    console.error(`${name}: INVALID, ${errors.length} problem(s)`);
    process.exitCode = 1;
    return;
  }
  for (const line of lines) console.log(`${name}: ${line}`);
}
