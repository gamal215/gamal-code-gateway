import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";

const token = process.env.GITHUB_TOKEN;
if (!token) throw new Error("no token");
const owner = "gamal215";
const repo = "gamal-code-gateway";
const api = "https://api.github.com";

const files = execSync("git -C /home/sandbox/gw ls-files", { encoding: "utf8" })
  .split("\n")
  .filter(Boolean);

async function gh(path, method, body) {
  const res = await fetch(api + path, {
    method,
    headers: {
      authorization: "Bearer " + token,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "gateway-deploy",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(method + " " + path + " -> " + res.status + " " + text.slice(0, 300));
  return text ? JSON.parse(text) : {};
}

const tree = [];
for (const f of files) {
  const content = readFileSync("/home/sandbox/gw/" + f);
  const blob = await gh(`/repos/${owner}/${repo}/git/blobs`, "POST", {
    content: content.toString("base64"),
    encoding: "base64",
  });
  tree.push({ path: f, mode: "100644", type: "blob", sha: blob.sha });
  console.log("blob", f, content.length);
}

const newTree = await gh(`/repos/${owner}/${repo}/git/trees`, "POST", { tree });
const commit = await gh(`/repos/${owner}/${repo}/git/commits`, "POST", {
  message: process.env.COMMIT_MSG || "update",
  tree: newTree.sha,
  parents: process.env.PARENT ? [process.env.PARENT] : [],
});
const ref = await gh(`/repos/${owner}/${repo}/git/refs/heads/main`, "PATCH", { sha: commit.sha, force: true }).catch(
  async () => gh(`/repos/${owner}/${repo}/git/refs`, "POST", { ref: "refs/heads/main", sha: commit.sha })
);
console.log("commit", commit.sha, "tree", newTree.sha);
