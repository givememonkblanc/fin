// The JSON Schema subset used by Fin. The same object goes to tools/list and the dispatch validator.
type Scalar =
  | { type:"string"; pattern?:string; enum?:string[]; description?:string }
  | { type:"integer"; minimum?:number; maximum?:number; description?:string }
  | { type:"boolean"; description?:string };
type Field = Scalar | InputSchema | { anyOf: InputSchema[] };
type Condition = {required:string[]; properties?:Record<string,{enum:string[]}>};
type Rule = {if:Condition | {not:Condition | {anyOf:Condition[]}}; then:{required:string[]}};
export interface InputSchema {
  type:"object";
  properties:Record<string,Field>;
  additionalProperties:false;
  required:string[];
  allOf?:Rule[];
}

export function objectInput(properties:InputSchema["properties"] = {}, required = Object.keys(properties),
    rules:Pick<InputSchema,"allOf"> = {}): InputSchema {
  return {type:"object",properties,required,additionalProperties:false,...rules};
}

export function text(description?:string, pattern="\\S"): Scalar {
  return {type:"string",pattern,description};
}
export const choice = (...values:string[]):Scalar => ({type:"string",enum:values});
export const integer = (minimum:number, maximum:number):Scalar => ({type:"integer",minimum,maximum});
export function when(field:string, required:string[], ...values:string[]):Rule {
  return {if:{required:[field], properties:values.length ? {[field]:{enum:values}} : undefined},then:{required}};
}

// Avoid a top-level anyOf. Some model endpoints return empty arguments for that shape.
export function whenMissing(field:string, required:string[]):Rule {
  return {if:{not:{required:[field]}},then:{required}};
}

export type InputIssue = {field:string; expected:string};

// Report only schema-defined paths. Never echo an unexpected key, actual input or a credential.
export function validateInput(schema:InputSchema, raw:unknown, path = ""):InputIssue | undefined {
  const issue = (field:string,expected:string) => ({field:path+field, expected});
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return issue("$","object");
  const args = raw as Record<string,unknown>;
  const has = (key:string) => Object.hasOwn(args,key) && args[key] !== undefined;
  const required = new Set(schema.required);
  for (const rule of schema.allOf ?? []) {
    const applies = "not" in rule.if ? ("anyOf" in rule.if.not
      ? !rule.if.not.anyOf.some(c => c.required.every(has)) : !rule.if.not.required.every(has))
      : rule.if.required.every(has) && Object.entries(rule.if.properties ?? {}).every(([k,v]) =>
          v.enum.some(value => value === args[k]));
    if (applies) {
      for (const field of rule.then.required) required.add(field);
    }
  }
  for (const key of required) if (!has(key)) return issue(key,"required");
  for (const [key,value] of Object.entries(args)) {
    if (value === undefined) continue;
    if (!Object.hasOwn(schema.properties,key)) return issue("$","only declared fields");
    const spec = schema.properties[key];
    if (!("type" in spec)) {
      if (spec.anyOf.every(s => validateInput(s,value))) return issue(key,"one declared command variant");
    } else if (spec.type === "object") {
      const nested = validateInput(spec,value,path+key+".");
      if (nested) return nested;
    } else if (spec.type === "string") {
      if (typeof value !== "string") return issue(key,"string");
      if (spec.enum && !spec.enum.includes(value)) return issue(key,spec.enum.join(" | "));
      if (spec.pattern && !new RegExp(spec.pattern,"u").test(value)) return issue(key,spec.description || "non-empty string");
    } else if (spec.type === "integer") {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < (spec.minimum ?? -Infinity)
          || value > (spec.maximum ?? Infinity)) return issue(key,`integer ${spec.minimum}..${spec.maximum}`);
    } else if (typeof value !== "boolean") return issue(key,"boolean");
  }
}
