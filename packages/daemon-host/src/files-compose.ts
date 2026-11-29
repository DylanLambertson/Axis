// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a PR 5b (docs/design/files-contract.md section 2): the one predicate for serving axis.files/1. Only Linux has the
// anchored root (descriptor paths); every other host would refuse each call, so there the contract is not served at all:
// `hello` does not offer it and no method of it exists.
import { contracts, FILES_CONTRACT } from "@axis/protocol";

export const servesFiles = (platform: NodeJS.Platform): boolean => platform === "linux" && process.platform === "linux";

/** The host's contract list without axis.files when the predicate does not hold; unchanged when it does. */
export function composeFiles<C extends { readonly contracts?: readonly string[] | undefined; readonly platform: NodeJS.Platform }>(config: C): C {
  if (servesFiles(config.platform)) return config;
  const ids = config.contracts ?? [...new Set(Object.keys(contracts).map((k) => k.slice(0, k.indexOf("/"))))];
  return { ...config, contracts: ids.filter((c) => c !== FILES_CONTRACT) };
}
