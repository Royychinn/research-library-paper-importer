const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "paper-importer.js"), "utf8");
const destination = "D:\\Papers";
const primary = destination + "\\paper.pdf";
const sidecar = destination + "\\data.csv";
const external = "C:\\Inbox\\data.csv";
const renamed = destination + "\\renamed.pdf";

function fixture({ supplement = sidecar, linked = [], failure = "" } = {}) {
  const files = new Map([[primary, "paper"], [supplement, "data"]]);
  const links = [], moves = [], erased = [];
  const runLog = { records: [] };
  function fileAt(value) {
    return {
      path: value,
      get leafName() { return path.win32.basename(this.path); },
      get parent() { return fileAt(path.win32.dirname(this.path)); },
      exists() { return this.path === destination || files.has(this.path); },
      isFile() { return files.has(this.path); },
      clone() { return fileAt(this.path); },
      append(name) { this.path = path.win32.join(this.path, name); },
      moveTo(dir, name) {
        const target = path.win32.join(dir.path, name);
        moves.push([this.path, target]);
        files.set(target, files.get(this.path));
        files.delete(this.path);
        this.path = target;
      }
    };
  }
  const Zotero = {
    File: { pathToFile: fileAt },
    Libraries: { userLibraryID: 1 },
    RecognizeDocument: { canRecognize: () => false },
    logError() {},
    Item: class {
      setField() {}
      getField() { return "Paper"; }
      addTag() {}
      isAttachment() { return false; }
      async saveTx() { this.id = 10; }
      async eraseTx() { erased.push(this.id); }
    },
    Attachments: {
      async linkFromFile({ file }) {
        const current = fileAt(file);
        return {
          id: links.push(file),
          isAttachment: () => true,
          getFilePath: () => current.path,
          async saveTx() {
            if (failure === "save") throw new Error("attachment save failed");
          },
          async eraseTx() { erased.push(this.id); },
          async renameAttachmentFile(name) {
            if (this.id === 2 && failure) {
              if (failure === "conflict") files.set(primary, "other paper");
              throw new Error("sidecar rename failed");
            }
            current.moveTo(current.parent, name);
            return true;
          }
        };
      }
    }
  };
  const context = { Zotero, ChromeUtils: { importESModule: () => ({}) }, Services: { prompt: { confirm: () => true } } };
  vm.runInNewContext(source, context);
  const plugin = context.ResearchLibraryPaperImporter;
  plugin.config.destinationDir = destination;
  plugin.writeRunLog = async () => "memory";
  plugin.existingLinkedFilePaths = async () => linked;
  plugin.parentTextAndKeywordTags = async () => [];
  plugin.makePrimaryFileName = () => "renamed.pdf";
  const plan = plugin.planArticle([primary, supplement], "Paper", null, []);
  const run = (options = {}) => plugin.executePlan(plan, { runLog, archiveFolder: false, ...options });
  return { plugin, Zotero, files, links, moves, erased, records: runLog.records, run };
}

test("ordinary imports skip linked sidecars before moving them", async () => {
  const f = fixture({ supplement: external, linked: [external] });
  const { logRecord } = await f.run();
  assert.equal(f.files.get(external), "data");
  assert.deepEqual(f.links, [primary]);
  assert.deepEqual(Array.from(logRecord.skipped, row => ({ ...row })), [
    { path: external, reason: "already_linked_same_path" }
  ]);
});

test("rebuilding keeps shared files at their linked paths", async () => {
  const f = fixture({ supplement: external, linked: [primary, external] });
  await f.run({ allowAlreadyLinkedSidecars: true, logStatus: "rebuilt_existing" });
  assert.deepEqual(f.links, [primary, external]);
  assert.deepEqual(f.moves, []);
});

test("rollback restores a PDF renamed within the destination", async () => {
  const f = fixture({ failure: "rename" });
  await assert.rejects(f.run(), /sidecar rename failed/);
  assert.equal(f.files.get(primary), "paper");
  assert.equal(f.files.has(renamed), false);
  assert.equal(f.records[0].status, "rolled_back");
  assert.equal(f.records[0].recoveryRequired, false);
});

test("rollback protects an occupied original path and flags manual recovery", async () => {
  const f = fixture({ failure: "conflict" });
  await assert.rejects(f.run(), /sidecar rename failed/);
  assert.equal(f.files.get(primary), "other paper");
  assert.equal(f.files.get(renamed), "paper");
  assert.equal(f.records[0].recoveryRequired, true);
  assert.equal(f.records[0].status, "error_recovery_required");
});

test("rollback erases the saved fallback parent when saving its attachment fails", async () => {
  const f = fixture({ failure: "save" });
  await assert.rejects(f.run(), /attachment save failed/);
  assert.deepEqual(f.erased, [1, 10]);
  assert.equal(f.records[0].status, "rolled_back");
});

test("a batch refreshes links once after preview and keeps newly linked files in place", async () => {
  const f = fixture({ supplement: external });
  let scans = 0;
  const p = f.plugin;
  p.existingLinkedFilePaths = async () => ++scans === 1 ? [] : [external];
  p.collectFilesRecursive = () => [];
  p.sha256 = async name => name;
  p.confirmPlans = () => true;
  p.alert = () => {};
  const other = destination + "\\other.pdf";
  f.files.set(other, "other paper");
  const plans = [
    p.planArticle([primary, external], "Paper", null, []),
    p.planArticle([other, renamed], "Other", null, [])
  ];
  plans[1].primaryPath = other;
  plans[1].sidecarPaths = [renamed];
  p.makePrimaryFileName = (_parent, item) => item.id === 1 ? "renamed.pdf" : "second.pdf";
  await p.runPlansWithPreview(null, plans, "inbox");
  assert.equal(scans, 2);
  assert.deepEqual(f.links, [primary, other]);
  assert.equal(f.files.get(external), "data");
  assert.equal(f.files.get(renamed), "paper");
});

test("a shared primary is protected without promoting a supplement to primary", async () => {
  const { plugin: p } = fixture({ linked: [primary, primary.toLowerCase()] });
  const parent = { id: 1, getField: () => "Paper" };
  const calls = [];
  const info = (id, name) => ({
    filename: name, path: destination + "\\" + name,
    item: {
      id, getFilePath: () => destination + "\\" + name,
      async renameAttachmentFile(target) { calls.push(target); return true; }
    }
  });
  p.getSelectedParentItems = () => [parent];
  p.fileAttachmentInfos = async () => ({ attachments: [info(1, "paper.pdf"), info(2, "SI.pdf")], skipped: [] });
  p.makeSidecarFileName = () => "Paper_Supplement01.pdf";
  p.alert = () => {};
  p.handleError = (_window, error) => { throw error; };
  let log;
  p.writeRunLog = async value => { log = value; return "memory"; };
  await p.renameSelectedItemAttachments(null);
  assert.deepEqual(calls, ["Paper_Supplement01.pdf"]);
  assert.equal(log.records[0].skipped[0].reason, "shared_linked_path");
});

test("Zotero rename failure codes are errors while a successful no-op stays unchanged", async () => {
  const { plugin: p } = fixture();
  for (const result of [false, -1, -2, true]) {
    const item = { getFilePath: () => primary, renameAttachmentFile: async () => result };
    if (result === true) assert.equal(await p.renameFile(item, "paper.pdf"), false);
    else await assert.rejects(p.renameFile(item, "renamed.pdf"), /Rename failed/);
  }
});

test("recognition auto-renaming a shared PDF is reversed before rebuild completes", async () => {
  const f = fixture({ linked: [primary, sidecar] });
  f.Zotero.RecognizeDocument = {
    canRecognize: () => true,
    recognizeItems: async ([item]) => item.renameAttachmentFile("auto.pdf")
  };
  const result = await f.run({ allowAlreadyLinkedSidecars: true, logStatus: "rebuilt_existing" });
  assert.equal(f.files.get(primary), "paper");
  assert.equal(result.logRecord.primary.finalPath, primary);
  assert.equal(f.files.has(destination + "\\auto.pdf"), false);
});
