/** {@link readYamlSpec} with this workspace's `yaml` package. */

import { Composer, Lexer, Parser, isAlias, isMap, isScalar, isSeq } from 'yaml';

import { readYamlSpec } from '@ferrum-nexus/shared';

/**
 * Read an OpenAPI document written as YAML as plain data, in time that grows
 * with its length only.
 *
 * @throws YamlSpecError when the document is not well-formed or passes a limit
 */
export function parseYamlSpec(text: string): unknown {
  return readYamlSpec({ Composer, Lexer, Parser, isAlias, isMap, isScalar, isSeq }, text);
}
