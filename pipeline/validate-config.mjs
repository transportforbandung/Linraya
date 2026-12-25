#!/usr/bin/env node
// Validates every config file against its JSON Schema (config/schemas/).
// A small validator for the subset of JSON Schema these schemas use:
// type, properties, required, additionalProperties, patternProperties, items,
// enum, pattern, minimum, maximum, minItems, oneOf, $ref to #/$defs/...
//
// Usage: node pipeline/validate-config.mjs [config-dir]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const typeOf = v => Array.isArray(v) ? 'array' : v === null ? 'null' : Number.isInteger(v) ? 'integer' : typeof v;

export function validate(schema, value, root = schema, at = '$') {
  const errs = [];
  if (schema.$ref) {
    const def = schema.$ref.replace('#/$defs/', '');
    return validate(root.$defs[def], value, root, at);
  }
  if (schema.oneOf) {
    const ok = schema.oneOf.filter(s => validate(s, value, root, at).length === 0).length;
    if (ok !== 1) errs.push(`${at}: matches ${ok} of the allowed forms, expected exactly 1`);
    return errs;
  }
  if (schema.type) {
    const types = [].concat(schema.type);
    const t = typeOf(value);
    if (!types.includes(t) && !(t === 'integer' && types.includes('number'))) {
      return [`${at}: expected ${types.join(' or ')}, got ${t}`];
    }
  }
  if (schema.enum && !schema.enum.includes(value)) errs.push(`${at}: must be one of ${schema.enum.join(', ')}`);
  if (typeof value === 'string' && schema.pattern && !new RegExp(schema.pattern).test(value)) errs.push(`${at}: "${value}" does not match ${schema.pattern}`);
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errs.push(`${at}: ${value} < minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errs.push(`${at}: ${value} > maximum ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errs.push(`${at}: needs at least ${schema.minItems} items`);
    if (schema.items) value.forEach((v, i) => errs.push(...validate(schema.items, v, root, `${at}[${i}]`)));
  }
  if (typeOf(value) === 'object') {
    for (const r of schema.required ?? []) if (!(r in value)) errs.push(`${at}: missing required "${r}"`);
    for (const [k, v] of Object.entries(value)) {
      if (schema.properties?.[k]) { errs.push(...validate(schema.properties[k], v, root, `${at}.${k}`)); continue; }
      const pp = schema.patternProperties && Object.entries(schema.patternProperties).find(([p]) => new RegExp(p).test(k));
      if (pp) { errs.push(...validate(pp[1], v, root, `${at}.${k}`)); continue; }
      if (schema.additionalProperties === false) errs.push(`${at}: unknown field "${k}"`);
      else if (typeof schema.additionalProperties === 'object') errs.push(...validate(schema.additionalProperties, v, root, `${at}.${k}`));
    }
  }
  return errs;
}

/** Validates each config/<name>.json that has config/schemas/<name>.schema.json. */
export function validateConfigDir(dir = 'config') {
  const schemaDir = path.join(dir, 'schemas');
  const errors = [];
  if (!fs.existsSync(schemaDir)) return [`no schema directory ${schemaDir}`];
  for (const f of fs.readdirSync(schemaDir)) {
    const name = f.replace('.schema.json', '');
    const file = path.join(dir, `${name}.json`);
    if (!fs.existsSync(file)) continue;
    let data;
    try { data = JSON.parse(fs.readFileSync(file, 'utf-8')); } catch (e) { errors.push(`${name}.json: not valid JSON (${e.message})`); continue; }
    const schema = JSON.parse(fs.readFileSync(path.join(schemaDir, f), 'utf-8'));
    for (const e of validate(schema, data)) errors.push(`${name}.json ${e}`);
  }
  return errors;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const errors = validateConfigDir(process.argv[2] ?? 'config');
  if (errors.length) { for (const e of errors) console.error(e); process.exit(1); }
  console.log('Config valid.');
}
