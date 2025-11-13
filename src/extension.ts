// src/extension.ts
import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import * as child_process from "child_process";
import { promisify } from "util";
import { Octokit } from "@octokit/rest";
import * as yaml from "js-yaml";

const exec = promisify(child_process.exec);
function runGit(args: string[], cwd?: string) {
  const cmd = `git ${args.join(" ")}`;
  return exec(cmd, { cwd, maxBuffer: 30 * 1024 * 1024 });
}

// Hard-coded target folder (you requested: "zet gewoon in addons")
const ADDONS_FOLDER = "addons";

/* -------------------------
   Activation
   ------------------------- */
export function activate(context: vscode.ExtensionContext) {
  console.log("Activating synvio_addons_vscode_extension...");

  const treeProvider = new SynvioTreeProvider(context);
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider("synvio.addons", treeProvider)
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("synvio.openAddonsPanel", () =>
      openAddonsPanel(context)
    ),
    vscode.commands.registerCommand("synvio.addAddons", () =>
      openAddonsPanel(context)
    ),
    vscode.commands.registerCommand("synvio.updateAddons", () =>
      updateAddonsWizard()
    ),
    vscode.commands.registerCommand("synvio.refreshAddonsView", () =>
      treeProvider.refresh()
    ),
    vscode.commands.registerCommand("addons.showChanges", showAddonChanges),
    vscode.commands.registerCommand("addons.pushChanges", pushAddonChanges),
    vscode.commands.registerCommand("synvio.setupWorkspace", () =>
      setupWorkspace()
    )
  );

  console.log("synvio extension activated");
}
export function deactivate() {
  /* noop */
}

/* -------------------------
   TreeDataProvider (buttons)
   ------------------------- */
class TreeItemData extends vscode.TreeItem {
  constructor(
    public readonly label: string,
    public readonly collapsibleState: vscode.TreeItemCollapsibleState,
    public readonly command?: vscode.Command,
    public readonly id?: string
  ) {
    super(label, collapsibleState);
  }
}

class SynvioTreeProvider implements vscode.TreeDataProvider<TreeItemData> {
  private _onDidChangeTreeData: vscode.EventEmitter<
    TreeItemData | undefined | void
  > = new vscode.EventEmitter();
  readonly onDidChangeTreeData: vscode.Event<TreeItemData | undefined | void> =
    this._onDidChangeTreeData.event;
  constructor(private context: vscode.ExtensionContext) {}
  refresh(): void {
    this._onDidChangeTreeData.fire();
  }
  getTreeItem(element: TreeItemData): vscode.TreeItem {
    return element;
  }
  getChildren(element?: TreeItemData): Thenable<TreeItemData[]> {
    if (!element) {
      const items: TreeItemData[] = [];
      // Left column buttons
      items.push(
        new TreeItemData(
          "➕ Add Addons",
          vscode.TreeItemCollapsibleState.None,
          {
            command: "synvio.addAddons",
            title: "Add Addons",
          },
          "add-addons"
        )
      );
      items.push(
        new TreeItemData(
          "🔄 Update Addons",
          vscode.TreeItemCollapsibleState.None,
          {
            command: "synvio.updateAddons",
            title: "Update Addons",
          },
          "update-addons"
        )
      );
      items.push(
        new TreeItemData(
          "📝 Show Addon Changes",
          vscode.TreeItemCollapsibleState.None,
          {
            command: "addons.showChanges",
            title: "Show Addon Changes",
          },
          "show-changes"
        )
      );
      items.push(
        new TreeItemData(
          "⬆️ Push Addon Changes",
          vscode.TreeItemCollapsibleState.None,
          {
            command: "addons.pushChanges",
            title: "Push Addon Changes",
          },
          "push-changes"
        )
      );
      items.push(
        new TreeItemData(
          "⚙️ Setup Workspace",
          vscode.TreeItemCollapsibleState.None,
          {
            command: "synvio.setupWorkspace",
            title: "Setup Workspace",
          },
          "setup-workspace"
        )
      );
      return Promise.resolve(items);
    }
    return Promise.resolve([]);
  }
}

/* -------------------------
   Webview: Add UI (left actions in activity view, content area only handles add)
   ------------------------- */
async function openAddonsPanel(context: vscode.ExtensionContext) {
  const panel = vscode.window.createWebviewPanel(
    "synvioAddons",
    "synvio Addons",
    vscode.ViewColumn.One,
    { enableScripts: true, retainContextWhenHidden: true }
  );
  panel.webview.html = getWebviewContent(panel.webview, context.extensionUri);

  panel.webview.onDidReceiveMessage(async (msg) => {
    try {
      if (msg.command === "action.add") {
        // show add area and send repos
        panel.webview.postMessage({ command: "showAdd" });
        const repos = await fetchRepos();
        panel.webview.postMessage({ command: "repos", repos });
      } else if (msg.command === "getBranches") {
        const branches = await fetchBranches(msg.repoFullName);
        panel.webview.postMessage({ command: "branches", branches });
      } else if (msg.command === "getModules") {
        const modules = await fetchModules(msg.repoFullName, msg.branch);
        panel.webview.postMessage({ command: "modules", modules });
      } else if (msg.command === "addSelectedAddons") {
        await addSelectedAddons(
          msg.repoFullName,
          msg.repoUrl,
          msg.branch,
          msg.modules
        );
        panel.webview.postMessage({ command: "added", success: true });
      }
    } catch (e: any) {
      console.error("Webview handler error:", e);
      panel.webview.postMessage({
        command: "error",
        message: e?.message || String(e),
      });
    }
  });
}

/* -------------------------
   GitHub auth helpers
   ------------------------- */
async function getOctokit(): Promise<Octokit> {
  try {
    const session = await vscode.authentication.getSession(
      "github",
      ["repo", "read:org"],
      { createIfNone: true }
    );
    if (session && session.accessToken)
      return new Octokit({ auth: session.accessToken });
  } catch (err) {
    console.warn("vscode.authentication failed:", err);
  }
  const tokenFromSettings = vscode.workspace
    .getConfiguration()
    .get<string>("synvio.githubToken");
  const envToken = process.env.GITHUB_TOKEN;
  const token = tokenFromSettings || envToken;
  if (!token)
    throw new Error(
      "Geen GitHub-authenticatie beschikbaar. Gebruik VS Code GitHub login of stel synvio.githubToken / GITHUB_TOKEN in."
    );
  return new Octokit({ auth: token });
}

/* -------------------------
   Setup Workspace: Install Extensions & Configure Settings
   ------------------------- */
async function setupWorkspace() {
  const recommendedExtensions = [
    "GitHub.copilot",
    "GitHub.copilot-chat",
    "vscode-icons-team.vscode-icons",
    "usernamehw.errorlens",
    "eamodio.gitlens",
    "esbenp.prettier-vscode",
    "redhat.vscode-xml",
    "mhutchie.git-graph",
    "ms-python.black-formatter",
    "mechatroner.rainbow-csv",
  ];

  const settingsToApply: Record<string, any> = {
    "editor.defaultFormatter": "esbenp.prettier-vscode",
    "editor.formatOnSave": true,
    "editor.formatOnPaste": true,
    "diffEditor.ignoreTrimWhitespace": false,
    "files.autoSave": "afterDelay",
    "[html]": {
      "editor.defaultFormatter": "vscode.html-language-features",
    },
    "[python]": {
      "editor.formatOnType": true,
      "editor.defaultFormatter": "ms-python.black-formatter",
    },
    "[xml]": {
      "editor.defaultFormatter": "redhat.vscode-xml",
      "editor.formatOnSave": true,
    },
    "[json]": {
      "editor.defaultFormatter": "esbenp.prettier-vscode",
      "editor.formatOnSave": true,
    },
    "[javascript]": {
      "editor.defaultFormatter": "esbenp.prettier-vscode",
      "editor.formatOnSave": true,
    },
    "[typescript]": {
      "editor.defaultFormatter": "esbenp.prettier-vscode",
      "editor.formatOnSave": true,
    },
    "xml.format.maxLineWidth": 200,
    "xml.codeLens.enabled": true,
    "diffEditor.hideUnchangedRegions.enabled": true,
    "git.openRepositoryInParentFolders": "never",
    "git.enableSmartCommit": true,
    "explorer.confirmDragAndDrop": false,
    "workbench.startupEditor": "none",
    "workbench.iconTheme": "vscode-icons",
  };

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: "Synvio Workspace Setup",
      cancellable: false,
    },
    async (progress) => {
      progress.report({ message: "Extensions worden geïnstalleerd..." });

      // Install extensions
      let installedCount = 0;
      for (const extId of recommendedExtensions) {
        try {
          await vscode.commands.executeCommand(
            "workbench.extensions.installExtension",
            extId
          );
          installedCount++;
          progress.report({
            message: `Extensions: ${installedCount}/${recommendedExtensions.length}`,
            increment: (1 / recommendedExtensions.length) * 50,
          });
        } catch (e) {
          console.error(`Failed to install ${extId}:`, e);
        }
      }

      progress.report({ message: "Instellingen worden geconfigureerd..." });

      // Apply user-level (global) settings ONLY
      const config = vscode.workspace.getConfiguration();
      let appliedSettings = 0;
      for (const [key, value] of Object.entries(settingsToApply)) {
        try {
          await config.update(key, value, vscode.ConfigurationTarget.Global);
          appliedSettings++;
        } catch (e) {
          console.error(`Failed to apply global setting ${key}:`, e);
        }
      }

      progress.report({ message: "Setup voltooid!", increment: 50 });
    }
  );

  vscode.window.showInformationMessage(
    "✅ Workspace setup voltooid! Extensions zijn geïnstalleerd en instellingen geconfigureerd."
  );
}

/* -------------------------
   fetchRepos / fetchBranches / fetchModules
   ------------------------- */
async function fetchRepos(): Promise<any[]> {
  const octo = await getOctokit();
  const repos: any[] = [];
  let page = 1;
  while (true) {
    const res = await octo.repos.listForAuthenticatedUser({
      per_page: 100,
      page,
    });
    repos.push(...res.data);
    if (res.data.length < 100) break;
    page++;
  }
  return repos.map((r) => ({
    name: r.name,
    full_name: r.full_name,
    ssh_url: r.ssh_url,
    clone_url: r.clone_url,
    private: r.private,
  }));
}

async function fetchBranches(repoFullName: string): Promise<string[]> {
  const [owner, repo] = repoFullName.split("/");
  const octo = await getOctokit();
  const branches: string[] = [];
  let page = 1;
  while (true) {
    const res = await octo.repos.listBranches({
      owner,
      repo,
      per_page: 100,
      page,
    });
    branches.push(...res.data.map((b) => b.name));
    if (res.data.length < 100) break;
    page++;
  }
  return branches;
}

async function fetchModules(
  repoFullName: string,
  branch: string
): Promise<{ name: string; path: string }[]> {
  const [owner, repo] = repoFullName.split("/");
  const octo = await getOctokit();

  const branchRes = await octo.repos.getBranch({ owner, repo, branch });
  let treeSha: string | undefined;
  try {
    treeSha = (branchRes.data.commit as any).commit.tree.sha;
  } catch {
    treeSha = undefined;
  }
  if (!treeSha) {
    const commitSha =
      (branchRes.data.commit as any).sha ||
      (branchRes.data.commit as any).commit?.sha;
    if (!commitSha) throw new Error("Kan tree sha niet bepalen voor branch");
    const commitRes = await octo.git.getCommit({
      owner,
      repo,
      commit_sha: commitSha,
    });
    treeSha = commitRes.data.tree.sha;
  }

  const treeRes = await octo.git.getTree({
    owner,
    repo,
    tree_sha: treeSha!,
    recursive: "1",
  });
  const manifestFiles = (treeRes.data.tree || []).filter((entry: any) => {
    return (
      entry.type === "blob" &&
      (entry.path.endsWith("__manifest__.py") ||
        entry.path.endsWith("__openerp__.py"))
    );
  });

  const modulesMap: Record<string, string> = {};
  for (const f of manifestFiles) {
    const dir = path.dirname(f.path);
    const name = path.basename(dir);
    modulesMap[dir] = name;
  }

  const modules = Object.keys(modulesMap).map((p) => ({
    name: modulesMap[p],
    path: p,
  }));
  modules.sort((a, b) => a.name.localeCompare(b.name));
  return modules;
}

/* -------------------------
   Subtree helpers (clone & split)
   ------------------------- */
async function cloneAndMakeSplitBranch(
  repoUrl: string,
  branch: string,
  modulePath: string,
  id: string
) {
  const tmpRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), `synvio_subtree_${id}_`)
  );
  const tmpDir = tmpRoot;
  const splitBranch = `synvio-split-${id}`;
  try {
    await runGit([
      "clone",
      "--depth",
      "1",
      "--branch",
      branch,
      repoUrl,
      tmpDir,
    ]);
    await runGit(
      ["subtree", "split", "-P", modulePath, "-b", splitBranch],
      tmpDir
    );
    return { tmpDir, splitBranch };
  } catch (err) {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_) {}
    const tmpDir2 = fs.mkdtempSync(
      path.join(os.tmpdir(), `synvio_subtree_full_${id}_`)
    );
    await runGit(["clone", repoUrl, tmpDir2]);
    await runGit(["checkout", branch], tmpDir2);
    await runGit(["pull", "origin", branch], tmpDir2);
    await runGit(
      ["subtree", "split", "-P", modulePath, "-b", splitBranch],
      tmpDir2
    );
    return { tmpDir: tmpDir2, splitBranch };
  }
}

/* -------------------------
   ensure clean working tree helper
   ------------------------- */
async function ensureCleanWorkingTree(ws: string): Promise<void> {
  const { stdout } = await runGit(["status", "--porcelain"], ws);
  if (stdout.trim().length === 0) return;
  const choice = await vscode.window.showQuickPick(
    ["Commit changes", "Stash changes", "Cancel"],
    {
      placeHolder:
        "Je working tree bevat ongestage/ongecommitte wijzigingen. Kies wat te doen voordat we verdergaan.",
    }
  );
  if (!choice || choice === "Cancel")
    throw new Error("Operation cancelled because working tree not clean.");
  if (choice === "Commit changes") {
    const commitMsg = await vscode.window.showInputBox({
      prompt: "Commit message voor huidige wijzigingen",
      value: "WIP: save work before subtree operation",
    });
    if (!commitMsg)
      throw new Error("Geen commit message opgegeven; operatie geannuleerd.");
    await runGit(["add", "-A"], ws);
    await runGit(["commit", "-m", `"${commitMsg.replace(/"/g, '\\"')}"`], ws);
    vscode.window.showInformationMessage("Wijzigingen gecommit.");
    return;
  }
  if (choice === "Stash changes") {
    await runGit(
      ["stash", "push", "-u", "-m", '"WIP before subtree operation"'],
      ws
    );
    vscode.window.showInformationMessage(
      'Wijzigingen gestashed. Gebruik "git stash pop" om terug te halen nadat je gechecked hebt.'
    );
    return;
  }
}

/* -------------------------
   Add selected modules into addons/<module>
   ------------------------- */
async function addSingleModule(
  ws: string,
  repo: string,
  repoUrl: string,
  branch: string,
  module: { name: string; path: string },
  progress: (msg: string) => void
) {
  await ensureCleanWorkingTree(ws);

  const id = `${repo}-${module.name}-${Date.now()}`.replace(
    /[^a-zA-Z0-9-_]/g,
    ""
  );
  progress(`Prepare split for ${module.name}...`);
  const { tmpDir, splitBranch } = await cloneAndMakeSplitBranch(
    repoUrl,
    branch,
    module.path,
    id
  );
  try {
    progress(`Adding/updating subtree for ${module.name}...`);
    const remoteName = `tmp_synvio_${id}`;
    await runGit(["remote", "add", remoteName, tmpDir], ws);
    await runGit(["fetch", remoteName], ws);

    // place module directly under addons/<module>
    const prefix = path.posix
      .join(ADDONS_FOLDER, module.name)
      .replace(/\\/g, "/");
    const destPath = path.join(ws, ADDONS_FOLDER, module.name);

    if (!fs.existsSync(destPath)) {
      fs.mkdirSync(path.join(ws, ADDONS_FOLDER), { recursive: true });
      await runGit(
        [
          "subtree",
          "add",
          "--prefix",
          prefix,
          remoteName,
          splitBranch,
          "--squash",
        ],
        ws
      );
      progress(`Module ${module.name} toegevoegd onder ${prefix}`);
    } else {
      await runGit(
        [
          "subtree",
          "pull",
          "--prefix",
          prefix,
          remoteName,
          splitBranch,
          "--squash",
        ],
        ws
      );
      progress(`Module ${module.name} bijgewerkt onder ${prefix}`);
    }

    // write metadata .synvio.json next to module for later updates
    try {
      const meta = {
        upstream: repoUrl,
        branch: branch || "main",
        path: module.path,
        addedAt: new Date().toISOString(),
      };
      fs.writeFileSync(
        path.join(destPath, ".synvio.json"),
        JSON.stringify(meta, null, 2),
        "utf8"
      );
    } catch (e) {
      /* ignore metadata errors */
    }

    await runGit(["remote", "remove", remoteName], ws);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (e) {
      /* ignore */
    }
  }
}

async function addSelectedAddons(
  repoFullName: string,
  repoUrl: string,
  branch: string,
  modules: { name: string; path: string }[]
) {
  const ws = vscode.workspace.workspaceFolders?.[0].uri.fsPath;
  if (!ws) throw new Error("Open een workspace voordat je addons toevoegt.");
  const [owner, repo] = repoFullName.split("/");

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Import selected modules from ${repoFullName}`,
      cancellable: false,
    },
    async (p) => {
      for (const m of modules) {
        p.report({ message: `Processing ${m.name}...` });
        try {
          await addSingleModule(ws, repo, repoUrl, branch || "main", m, (msg) =>
            p.report({ message: msg })
          );
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Fout bij import ${m.name}: ${e?.message || e}`
          );
        }
      }
    }
  );

  // update addons.yaml (only module names)
  const addonsYamlPath = path.join(ws, "addons.yaml");
  let doc: any = {};
  if (fs.existsSync(addonsYamlPath)) {
    try {
      doc = yaml.load(fs.readFileSync(addonsYamlPath, "utf8")) || {};
    } catch {
      doc = {};
    }
  }
  doc.addons = Array.isArray(doc?.addons) ? doc.addons : [];
  for (const m of modules) {
    const entry = `${m.name}`;
    if (!doc.addons.includes(entry)) doc.addons.push(entry);
  }
  fs.writeFileSync(addonsYamlPath, yaml.dump(doc), "utf8");

  vscode.window.showInformationMessage(
    "Geselecteerde modules zijn toegevoegd naar addons/."
  );
}

/* -------------------------
   Helpers: list added modules
   ------------------------- */
async function listAddedModules(): Promise<
  { module: string; fullPath: string }[]
> {
  const ws = vscode.workspace.workspaceFolders?.[0].uri.fsPath;
  if (!ws) throw new Error("Open workspace first.");
  const absAddons = path.join(ws, ADDONS_FOLDER);
  if (!fs.existsSync(absAddons)) return [];
  const entries = await fs.promises.readdir(absAddons, { withFileTypes: true });
  const result: { module: string; fullPath: string }[] = [];
  for (const e of entries.filter((d) => d.isDirectory())) {
    result.push({ module: e.name, fullPath: path.join(absAddons, e.name) });
  }
  return result;
}

/* -------------------------
   Update wizard (nice UI)
   ------------------------- */
async function updateAddonsWizard() {
  const ws = vscode.workspace.workspaceFolders?.[0].uri.fsPath;
  if (!ws) {
    vscode.window.showErrorMessage("Open workspace first");
    return;
  }

  const added = await listAddedModules();
  if (added.length === 0) {
    vscode.window.showInformationMessage("Geen toegevoegde addons gevonden.");
    return;
  }

  const picks = await vscode.window.showQuickPick(
    added.map((a) => ({ label: a.module, description: a.fullPath })),
    { canPickMany: true, placeHolder: "Kies addon(s) om te updaten" }
  );
  if (!picks || picks.length === 0) return;

  for (const pick of picks) {
    const module = pick.label;
    const moduleFullPath = added.find((a) => a.module === module)!.fullPath;

    // metadata
    let defaultUpstream: any = {};
    const metaPath = path.join(moduleFullPath, ".synvio.json");
    if (fs.existsSync(metaPath)) {
      try {
        defaultUpstream = JSON.parse(fs.readFileSync(metaPath, "utf8")) || {};
      } catch (_) {}
    }

    // choose upstream repo
    const repos = await fetchRepos();
    const repoPick = await vscode.window.showQuickPick(
      repos.map((r) => ({
        label: r.full_name,
        description: r.private ? "private" : "",
        repoObj: r,
      })),
      { placeHolder: `Kies upstream repo voor ${module}`, ignoreFocusOut: true }
    );
    if (!repoPick) {
      vscode.window.showWarningMessage(
        `Geen upstream gekozen voor ${module}, overslaan.`
      );
      continue;
    }
    const upstreamFull = repoPick.repoObj.full_name;
    const upstreamUrl = repoPick.repoObj.clone_url || repoPick.repoObj.ssh_url;

    // branch
    const branches = await fetchBranches(upstreamFull);
    const branchPick = await vscode.window.showQuickPick(branches, {
      placeHolder: `Kies branch voor ${upstreamFull}`,
      ignoreFocusOut: true,
    });
    if (!branchPick) {
      vscode.window.showWarningMessage(
        `Geen branch gekozen voor ${module}, overslaan.`
      );
      continue;
    }

    // module path detection
    const upstreamModules = await fetchModules(upstreamFull, branchPick);
    let modulePath = module;
    const match = upstreamModules.find((m) => m.name === module);
    if (match) modulePath = match.path;
    else {
      const pickModule = await vscode.window.showQuickPick(
        upstreamModules.map((m) => ({ label: m.name, description: m.path, m })),
        {
          placeHolder:
            "Kies het pad van de module in upstream repo (of annuleer)",
          ignoreFocusOut: true,
        }
      );
      if (!pickModule) {
        vscode.window.showWarningMessage(
          `Geen module path gekozen voor ${module}, overslaan.`
        );
        continue;
      }
      modulePath = pickModule.m.path;
    }

    const ok = await vscode.window.showQuickPick(["Yes", "No"], {
      placeHolder: `Update ${module} from ${upstreamFull}#${branchPick} (path: ${modulePath})?`,
    });
    if (ok !== "Yes") {
      vscode.window.showInformationMessage(
        `Update voor ${module} geannuleerd.`
      );
      continue;
    }

    try {
      await ensureCleanWorkingTree(ws);
    } catch (e: any) {
      vscode.window.showWarningMessage(
        "Update geannuleerd: " + (e?.message || e)
      );
      continue;
    }

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Updating ${module}...`,
      },
      async (progress) => {
        progress.report({ message: "Preparing split..." });
        const id = `${module}-${Date.now()}`.replace(/[^a-zA-Z0-9-_]/g, "");
        try {
          const { tmpDir, splitBranch } = await cloneAndMakeSplitBranch(
            upstreamUrl,
            branchPick,
            modulePath,
            id
          );
          try {
            const remoteName = `tmp_synvio_${id}`;
            await runGit(["remote", "add", remoteName, tmpDir], ws);
            await runGit(["fetch", remoteName], ws);
            const prefix = path.posix
              .join(ADDONS_FOLDER, module)
              .replace(/\\/g, "/");
            progress.report({ message: "Pulling subtree..." });
            await runGit(
              [
                "subtree",
                "pull",
                "--prefix",
                prefix,
                remoteName,
                splitBranch,
                "--squash",
              ],
              ws
            );
            await runGit(["remote", "remove", remoteName], ws);
            vscode.window.showInformationMessage(`Updated ${module}`);
            try {
              const meta = {
                upstream: upstreamUrl,
                branch: branchPick,
                path: modulePath,
                updatedAt: new Date().toISOString(),
              };
              fs.writeFileSync(
                path.join(moduleFullPath, ".synvio.json"),
                JSON.stringify(meta, null, 2),
                "utf8"
              );
            } catch (e) {}
          } finally {
            try {
              fs.rmSync(tmpDir, { recursive: true, force: true });
            } catch (_) {}
          }
        } catch (err: any) {
          vscode.window.showErrorMessage(
            `Fout bij update ${module}: ${err?.message || err}`
          );
        }
      }
    );
  }
}

/* -------------------------
   Robust askForAddonSubmodulePath (keeps compatibility)
   ------------------------- */
async function askForAddonSubmodulePath(): Promise<string> {
  const ws = vscode.workspace.workspaceFolders?.[0].uri.fsPath;
  if (!ws) throw new Error("Open workspace first.");

  // candidate parents (prioritize addons)
  const candidates = [
    path.join(ws, ADDONS_FOLDER),
    path.join(ws, "external"),
    path.join(ws, "external_addons"),
  ];

  let found = false;
  let repoFolders: { parent: string; names: string[] }[] = [];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      try {
        const names = (await fs.promises.readdir(p, { withFileTypes: true }))
          .filter((d) => d.isDirectory())
          .map((d) => d.name);
        if (names.length > 0) {
          repoFolders.push({ parent: p, names });
          found = true;
        }
      } catch (e) {
        /* ignore */
      }
    }
  }

  if (!found) {
    throw new Error(
      `Geen parent folder gevonden. Maak een map '${ADDONS_FOLDER}' of pas instellingen aan.`
    );
  }

  const entries: { label: string; description: string; parent: string }[] = [];
  for (const pf of repoFolders) {
    for (const name of pf.names)
      entries.push({ label: name, description: pf.parent, parent: pf.parent });
  }
  const chosen = await vscode.window.showQuickPick(
    entries.map((e) => ({ label: e.label, description: e.description })),
    { placeHolder: "Kies de repository (parent) waarin je module staat" }
  );
  if (!chosen) throw new Error("Geen repo gekozen");

  const selectedParent = entries.find(
    (e) => e.label === chosen.label && e.description === chosen.description
  )!.parent;
  const repoFullPath = path.join(selectedParent, chosen.label);
  const modules = (
    await fs.promises.readdir(repoFullPath, { withFileTypes: true })
  )
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  if (modules.length === 0)
    throw new Error("Geen modules gevonden in gekozen repo");

  const chosenModule = await vscode.window.showQuickPick(modules, {
    placeHolder: "Kies module (map) in gekozen repo",
  });
  if (!chosenModule) throw new Error("Geen module gekozen");

  return path.join(repoFullPath, chosenModule);
}

/* -------------------------
   Show / push routines (unchanged)
   ------------------------- */
async function showAddonChanges() {
  try {
    const addonPath = await askForAddonSubmodulePath();
    const submoduleRoot = path.dirname(addonPath);
    const gitExt = vscode.extensions.getExtension("vscode.git")?.exports;
    if (!gitExt) {
      vscode.window.showErrorMessage("Git extension niet beschikbaar");
      return;
    }
    const api = gitExt.getAPI(1);
    const repo = api.repositories.find(
      (r: any) => r.rootUri.fsPath === submoduleRoot
    );
    if (!repo) {
      vscode.window.showErrorMessage(
        "Git repo niet gevonden voor deze submodule"
      );
      return;
    }

    const changes = repo.state.workingTreeChanges.concat(
      repo.state.indexChanges
    );
    if (changes.length === 0) {
      vscode.window.showInformationMessage(
        "Geen wijzigingen gevonden voor deze addon."
      );
      return;
    }

    const pick = await vscode.window.showQuickPick(
      changes.map((c: any) => c.uri.fsPath),
      { canPickMany: true }
    );
    if (!pick) return;

    for (const f of pick) {
      const rel = path.relative(submoduleRoot, f);
      let headContent = "";
      try {
        const { stdout } = await exec(`git show HEAD:${rel}`, {
          cwd: submoduleRoot,
        });
        headContent = stdout;
      } catch (_) {
        headContent = "";
      }
      const tmp = path.join(
        os.tmpdir(),
        `odoo-addon-${path.basename(rel)}-head`
      );
      fs.writeFileSync(tmp, headContent || "", "utf8");
      await vscode.commands.executeCommand(
        "vscode.diff",
        vscode.Uri.file(tmp),
        vscode.Uri.file(f),
        `${rel} (HEAD ⇢ werk)`
      );
    }
  } catch (e: any) {
    vscode.window.showErrorMessage(
      "Fout bij show changes: " + (e?.message || String(e))
    );
  }
}

async function pushAddonChanges() {
  const ws = vscode.workspace.workspaceFolders?.[0].uri.fsPath;
  if (!ws) {
    vscode.window.showErrorMessage("Open workspace first");
    return;
  }
  try {
    const addonPath = await askForAddonSubmodulePath();
    const submoduleRoot = path.dirname(addonPath);
    const addonName = path.basename(addonPath);
    const message = await vscode.window.showInputBox({
      prompt: `Commit message voor ${addonName}`,
    });
    if (!message) {
      vscode.window.showWarningMessage("Commit message vereist");
      return;
    }
    const branch = `dev/vscode-${addonName}-${Date.now()}`;
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Pushing changes for ${addonName}...`,
      },
      async (p) => {
        p.report({ message: "Checkout branch in submodule" });
        await runGit(["checkout", "-B", branch], submoduleRoot);
        p.report({ message: "Staging & committing" });
        await runGit(["add", "."], submoduleRoot);
        await runGit(
          ["commit", "-m", `"${message.replace(/"/g, '\\"')}"`],
          submoduleRoot
        ).catch(() => {});
        p.report({ message: "Pushing branch" });
        await runGit(
          ["push", "--set-upstream", "origin", branch],
          submoduleRoot
        );
        const url = buildGitHubCompareUrl(submoduleRoot, branch);
        vscode.env.openExternal(vscode.Uri.parse(url));
        p.report({ message: "Updating parent pointer" });
        const rel = path.relative(ws, submoduleRoot);
        await runGit(["add", rel], ws);
        await runGit(
          ["commit", "-m", `"Update submodule ${rel} to branch ${branch}"`],
          ws
        ).catch(() => {});
        await runGit(["push"], ws);
        vscode.window.showInformationMessage(
          `Wijzigingen gepusht in branch ${branch}`
        );
      }
    );
  } catch (e: any) {
    vscode.window.showErrorMessage(
      "Fout bij push: " + (e?.message || String(e))
    );
  }
}

function buildGitHubCompareUrl(repoPath: string, branch: string): string {
  try {
    const originUrl = child_process
      .execSync("git remote get-url origin", { cwd: repoPath })
      .toString()
      .trim();
    let http = originUrl;
    if (originUrl.startsWith("git@")) {
      http = originUrl
        .replace(":", "/")
        .replace("git@", "https://")
        .replace(/\.git$/, "");
    } else {
      http = originUrl.replace(/\.git$/, "");
    }
    return `${http}/compare/${branch}`;
  } catch (e) {
    return "https://github.com";
  }
}

/* -------------------------
   Webview HTML (left-actions + add content)
   ------------------------- */
function getWebviewContent(webview: vscode.Webview, extensionUri: vscode.Uri) {
  return `<!DOCTYPE html>
<html lang="nl">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<title>synvio Addons</title>
<style>
  body{font-family:Segoe UI,Arial;padding:12px;margin:0;}
  .container { display:flex; height:100vh; box-sizing:border-box; }
  .sidebar { width:200px; border-right:1px solid #ddd; padding:12px; background:#f7f9fb; }
  .content { flex:1; padding:16px; overflow:auto; }
  .action-btn { display:block; width:100%; padding:10px 12px; margin-bottom:8px; border-radius:6px; border:1px solid #ccc; background:white; text-align:left; cursor:pointer; font-size:13px; }
  .action-btn:hover { background:#eef6ff; }
  .row{margin-bottom:12px;}
  .btn { padding:8px 12px; font-size:13px; margin-right:8px; cursor:pointer; border-radius:4px; border:1px solid #ccc; }
  .btn-primary { background:#0b6dbf; color:white; border-color:#0b6dbf; }
  .modules {max-height:400px; overflow:auto; border:1px solid #ddd; padding:8px;}
  .module {display:flex; align-items:center; margin-bottom:4px;}
  .module input{margin-right:8px;}
  .small{font-size:12px;color:#555;}
</style>
</head>
<body>
  <div class="container">
    <div class="sidebar">
      <button id="actAdd" class="action-btn">➕ Add Addons</button>
      <button id="actUpdate" class="action-btn">🔄 Update Addons</button>
      <button id="actShow" class="action-btn">📝 Show Addon Changes</button>
      <button id="actPush" class="action-btn">⬆️ Push Addon Changes</button>
    </div>
    <div class="content">
      <div id="addArea" style="display:none;">
        <h2>Add Addons</h2>
        <div class="row">
          <label class="small">1) Kies repository</label><br/>
          <select id="repos" style="width:100%"><option>Laad repositories...</option></select>
        </div>
        <div class="row">
          <label class="small">2) Kies branch</label><br/>
          <select id="branches" style="width:100%"><option>-- kies repo eerst --</option></select>
        </div>
        <div class="row">
          <button id="listModulesBtn" class="btn">Toon beschikbare modules</button>
        </div>
        <div class="row">
          <label class="small">3) Kies modules</label>
          <div class="modules" id="modulesList">Klik "Toon beschikbare modules" om te laden.</div>
        </div>
        <div class="row">
          <button id="importBtn" class="btn btn-primary">Add selected addons</button>
          <span id="status" class="small"></span>
        </div>
      </div>

      <div id="infoArea">
        <h2>Welkom</h2>
        <p>Kies links een actie: <strong>Add Addons</strong> om modules te importeren naar <code>addons/&lt;module&gt;</code>.<br/>
        Gebruik <strong>Update Addons</strong> om geïmporteerde modules bij te werken.</p>
      </div>
    </div>
  </div>

<script>
  const vscode = acquireVsCodeApi();
  function setStatus(msg) { document.getElementById('status').textContent = msg || ''; }

  document.getElementById('actAdd').addEventListener('click', () => {
    document.getElementById('addArea').style.display = 'block';
    document.getElementById('infoArea').style.display = 'none';
    vscode.postMessage({ command: 'action.add' });
  });
  document.getElementById('actUpdate').addEventListener('click', () => {
    vscode.postMessage({ command: 'action.update' });
  });
  document.getElementById('actShow').addEventListener('click', () => {
    vscode.postMessage({ command: 'action.show' });
  });
  document.getElementById('actPush').addEventListener('click', () => {
    vscode.postMessage({ command: 'action.push' });
  });

  window.addEventListener('message', event => {
    const msg = event.data;
    if (msg.command === 'showAdd') {
      // no-op (add area already shown)
    } else if (msg.command === 'repos') {
      const sel = document.getElementById('repos');
      sel.innerHTML = '';
      msg.repos.forEach(r => {
        const o = document.createElement('option');
        o.value = JSON.stringify(r);
        o.textContent = r.full_name + (r.private ? ' (private)' : '');
        sel.appendChild(o);
      });
      setStatus('Repos geladen.');
    } else if (msg.command === 'branches') {
      const sel = document.getElementById('branches');
      sel.innerHTML = '';
      msg.branches.forEach(b => {
        const o = document.createElement('option');
        o.value = b; o.textContent = b; sel.appendChild(o);
      });
      setStatus('Branches geladen.');
    } else if (msg.command === 'modules') {
      const cont = document.getElementById('modulesList');
      cont.innerHTML = '';
      if (!msg.modules || msg.modules.length === 0) {
        cont.textContent = 'Geen modules gevonden.';
        return;
      }
      msg.modules.forEach(m => {
        const div = document.createElement('div');
        div.className = 'module';
        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.value = JSON.stringify(m);
        const lbl = document.createElement('label');
        lbl.textContent = m.name + ' (' + m.path + ')';
        div.appendChild(chk); div.appendChild(lbl);
        cont.appendChild(div);
      });
      setStatus('Modules geladen.');
    } else if (msg.command === 'added') {
      if (msg.success) setStatus('Addons toegevoegd!');
      else setStatus('Fout bij toevoegen.');
    } else if (msg.command === 'error') {
      setStatus('Error: ' + msg.message);
    }
  });

  document.getElementById('listModulesBtn').addEventListener('click', () => {
    const repo = document.getElementById('repos').value;
    const branch = document.getElementById('branches').value;
    if (!repo) { setStatus('Kies een repo'); return; }
    const repoObj = JSON.parse(repo);
    setStatus('Laad modules...');
    vscode.postMessage({ command: 'getModules', repoFullName: repoObj.full_name, branch });
  });

  document.getElementById('repos').addEventListener('change', () => {
    const repo = document.getElementById('repos').value;
    if (repo) {
      const repoObj = JSON.parse(repo);
      setStatus('Laad branches...');
      vscode.postMessage({ command: 'getBranches', repoFullName: repoObj.full_name });
    }
  });

  document.getElementById('importBtn').addEventListener('click', () => {
    const repo = document.getElementById('repos').value;
    if (!repo) { setStatus('Kies eerst een repo'); return; }
    const repoObj = JSON.parse(repo);
    const branch = document.getElementById('branches').value;
    const checkboxes = Array.from(document.querySelectorAll('#modulesList input[type=checkbox]:checked'));
    if (checkboxes.length === 0) { setStatus('Selecteer minstens één module'); return; }
    const modules = checkboxes.map(cb => JSON.parse(cb.value));
    setStatus('Import gestart...');
    vscode.postMessage({ command: 'addSelectedAddons', repoFullName: repoObj.full_name, repoUrl: repoObj.clone_url || repoObj.ssh_url, branch, modules });
  });
</script>
</body>
</html>`;
}
