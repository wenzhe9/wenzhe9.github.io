const OWNER = "wenzhe9";
const REPOSITORY = "wenzhe9.github.io";
const BRANCH = "main";
const API_ROOT = `https://api.github.com/repos/${OWNER}/${REPOSITORY}`;

function bytesToBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

function textToBase64(text) {
  return bytesToBase64(new TextEncoder().encode(text));
}

function dataUrlToBase64(dataUrl) {
  const separator = dataUrl.indexOf(",");
  if (separator === -1) throw new Error("Invalid uploaded image.");
  return dataUrl.slice(separator + 1);
}

async function fileToBase64(file) {
  return bytesToBase64(new Uint8Array(await file.arrayBuffer()));
}

async function github(path, token, options = {}) {
  const response = await fetch(`https://api.github.com${path}`, {
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
      ...options.headers,
    },
  });

  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try {
      const body = await response.json();
      if (body.message) message = body.message;
    } catch {
      // Keep the HTTP status when GitHub does not return JSON.
    }
    throw new Error(`GitHub: ${message}`);
  }

  if (response.status === 204) return null;
  return response.json();
}

async function createBlob(token, content) {
  return github(`${API_ROOT.replace("https://api.github.com", "")}/git/blobs`, token, {
    method: "POST",
    body: JSON.stringify({ content, encoding: "base64" }),
  });
}

export function changedFields(content, base) {
  return Object.keys(content).filter((key) =>
    !key.startsWith("cvPdf") && JSON.stringify(content[key]) !== JSON.stringify(base[key])
  );
}

export async function publishSite({ content, base, cvChanged, token, getPdf }) {
  const changes = changedFields(content, base);
  if (!changes.length && !cvChanged) throw new Error("No changes to publish.");
  const refPath = `/repos/${OWNER}/${REPOSITORY}/git/ref/heads/${BRANCH}`;
  const ref = await github(refPath, token);
  const parentSha = ref.object.sha;
  const parentCommit = await github(`/repos/${OWNER}/${REPOSITORY}/git/commits/${parentSha}`, token);

  // Read and update the same commit. A concurrent push will fail the non-force ref update.
  const snapshot = await github(
    `/repos/${OWNER}/${REPOSITORY}/contents/public/site-content.json?ref=${parentSha}`, token
  );
  const bytes = Uint8Array.from(atob(snapshot.content), (char) => char.charCodeAt(0));
  const nextContent = JSON.parse(new TextDecoder().decode(bytes));
  for (const key of changes) {
    if (JSON.stringify(nextContent[key]) !== JSON.stringify(base[key])) {
      throw new Error(`Online ${key} changed. Sync the latest version before publishing.`);
    }
    nextContent[key] = structuredClone(content[key]);
  }
  const files = [];

  if (changes.includes("portrait") && nextContent.portrait?.startsWith("data:image/")) {
    files.push({ path: "public/uploads/portrait.jpg", content: dataUrlToBase64(nextContent.portrait) });
    nextContent.portrait = "/uploads/portrait.jpg";
  }

  const projects = changes.includes("projects") ? nextContent.projects : [];
  for (const [index, project] of projects.entries()) {
    if (project.image?.startsWith("data:image/")) {
      const path = `public/uploads/project-${index + 1}.jpg`;
      files.push({ path, content: dataUrlToBase64(project.image) });
      project.image = `/${path.replace(/^public\//, "")}`;
    }

    const projectPdf = await getPdf(project.storageKey || `project-${index}`);
    if (projectPdf) {
      const path = `public/uploads/project-${index + 1}.pdf`;
      files.push({ path, content: await fileToBase64(projectPdf) });
      project.pdfPath = `/${path.replace(/^public\//, "")}`;
      project.pdfName = projectPdf.name;
    } else if (!project.pdfName) {
      project.pdfPath = "";
    }
  }

  const dailyCollections = changes.includes("daily") ? [
    ["photography", nextContent.daily?.photography || []],
    ["cooking", nextContent.daily?.cooking?.items || []],
    ["cat", nextContent.daily?.cat?.items || []],
  ] : [];
  for (const [category, stories] of dailyCollections) {
    for (let index = 0; index < stories.length; index += 1) {
      const story = stories[index];
      if (story.image?.startsWith("data:image/")) {
        const path = `public/uploads/daily-${category}-${index + 1}.jpg`;
        files.push({ path, content: dataUrlToBase64(story.image) });
        story.image = `/${path.replace(/^public\//, "")}`;
      }
    }
  }

  if (cvChanged) {
    const cvPdf = await getPdf("cv");
    if (content.cvPdfName && cvPdf?.name !== content.cvPdfName) {
      throw new Error("Select the CV PDF again before publishing.");
    }
    if (content.cvPdfName) {
      files.push({ path: "public/uploads/cv.pdf", content: await fileToBase64(cvPdf) });
    }
    nextContent.cvPdfPath = content.cvPdfName ? "/uploads/cv.pdf" : "";
    nextContent.cvPdfName = content.cvPdfName;
  }

  files.push({
    path: "public/site-content.json",
    content: textToBase64(`${JSON.stringify(nextContent, null, 2)}\n`),
  });

  const treeEntries = await Promise.all(files.map(async (file) => {
    const blob = await createBlob(token, file.content);
    return { path: file.path, mode: "100644", type: "blob", sha: blob.sha };
  }));

  const tree = await github(`/repos/${OWNER}/${REPOSITORY}/git/trees`, token, {
    method: "POST",
    body: JSON.stringify({ base_tree: parentCommit.tree.sha, tree: treeEntries }),
  });
  const commit = await github(`/repos/${OWNER}/${REPOSITORY}/git/commits`, token, {
    method: "POST",
    body: JSON.stringify({
      message: "Update website content from visual editor",
      tree: tree.sha,
      parents: [parentSha],
    }),
  });
  await github(`/repos/${OWNER}/${REPOSITORY}/git/refs/heads/${BRANCH}`, token, {
    method: "PATCH",
    body: JSON.stringify({ sha: commit.sha, force: false }),
  });

  return { content: nextContent, commitSha: commit.sha };
}
