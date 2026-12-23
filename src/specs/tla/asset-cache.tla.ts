// Browser cache of /app.js across deploys: ops/openci-https.conf keeps *.js for an hour, site/build.ts writes its URL.
// Check: npx --yes tla@0.0.24 specs/tla/asset-cache.tla.ts -noTE -continue
// Setting HASH_CONTENT to false gives the fixed ?v=45 URL before openci#534, and pageRunsDeployedCode fails.
const HASH_CONTENT: boolean = true;

type Content = "a" | "b";
type Url = "hashA" | "hashB" | "fixed";

const urlOf = (content: Content): Url => (!HASH_CONTENT ? "fixed" : content === "a" ? "hashA" : "hashB");

let deployed: Content = "a";
let cache: { url: Url; content: Content }[] = [];
let ranStaleCode = false;

export const deploy = (next: Content) => { deployed = next; };
export const loadPage = () => {
  const url = urlOf(deployed);
  const hit = cache.filter((entry) => entry.url === url);
  if (hit.length === 0) cache = [...cache, { url, content: deployed }];
  else if (hit[0].content !== deployed) ranStaleCode = true;
};
export const cacheExpires = () => { cache = []; };

export const pageRunsDeployedCode = () => !ranStaleCode;
