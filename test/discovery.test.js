import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discover } from "../src/run.js";

test("invoice discovery preserves selection order, comments, directories and exclusions", async t => {
  const dir = await mkdtemp(join(tmpdir(), "invoice-selection-"));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const root = join(dir,"invoices");
  const sub = join(root,"sales");
  await mkdir(sub,{recursive:true});
  const files = [join(root,"a.xml"),join(root,".draft.pdf"),join(sub,"b.xml"),join(sub,"c.PDF")];
  for(const file of [...files,join(root,"notes.txt")]) await writeFile(file,"test");
  assert.deepEqual(await discover(root),[...files].sort());
  assert.deepEqual(await discover("!" + root),[]);
  assert.deepEqual(await discover(["# monthly",root,"!"+sub,files[2],files[0]].join("\r\n")),[...files.slice(0,3)].sort());
  assert.deepEqual(await discover([join(root,"**","*.xml"),"!"+files[2]].join("\n")),[files[0]]);
  if (process.platform !== "win32") {
    await symlink(sub,join(root,"alias"),"dir");
    assert.deepEqual(await discover(root),[...files].sort());
  }
});
