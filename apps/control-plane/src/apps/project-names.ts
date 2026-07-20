/**
 * Project name generator for infrastructure-facing prototype identifiers.
 *
 * Names are Heroku-like for operator readability, but they are not app slugs.
 * They include a stable short suffix from the durable app id so generated names
 * can safely back unique platform resources such as Artifacts repositories.
 */

const adjectives = [
  "amber",
  "brisk",
  "calm",
  "clever",
  "cosmic",
  "crimson",
  "dapper",
  "fuzzy",
  "gentle",
  "hidden",
  "lively",
  "lucky",
  "mellow",
  "nimble",
  "quiet",
  "rapid",
  "silver",
  "sunny",
  "tidy",
  "velvet",
];

const nouns = [
  "badger",
  "brook",
  "cedar",
  "comet",
  "dune",
  "falcon",
  "field",
  "harbor",
  "lantern",
  "meadow",
  "otter",
  "panda",
  "quartz",
  "river",
  "sparrow",
  "summit",
  "tempo",
  "willow",
  "yonder",
  "zephyr",
];

// Creates a stable, readable infrastructure handle from the app's durable id.
export function createProjectName(appId: string): string {
  const digest = createStableHexDigest(appId);
  const adjective = readNamePart(adjectives, digest.slice(0, 4));
  const noun = readNamePart(nouns, digest.slice(4, 8));

  return `${adjective}-${noun}-${digest.slice(8, 16)}`;
}

function readNamePart(parts: readonly string[], hex: string): string {
  const part = parts[parseInt(hex, 16) % parts.length];

  if (part === undefined) {
    throw new Error("project name word list was empty");
  }

  return part;
}

function createStableHexDigest(input: string): string {
  const durablePart = input.includes("_") ? input.slice(input.indexOf("_") + 1) : input;
  const uuidLikeHex = durablePart.toLowerCase().replaceAll(/[^a-f0-9]/g, "");

  if (uuidLikeHex.length >= 16) {
    return uuidLikeHex;
  }

  return createFnv1aHex(input).repeat(2);
}

function createFnv1aHex(input: string): string {
  let hash = 0x811c9dc5;

  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }

  return (hash >>> 0).toString(16).padStart(8, "0");
}
