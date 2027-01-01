// A bundler update refusal, or an underpriced preVerificationGas refusal, must not sign a rotation on a fresh leaf.
import { describe, expect, it } from "vitest";
import { getAddress, type Address, type Hex } from "viem";
import { MemoryStorage } from "../src/storage.ts";
import { BundlerRejection } from "../src/errors.ts";
import { USEROP_GAS } from "../src/useropGas.ts";
import { VERIFICATION_GAS_WITH_DEPLOY } from "../src/constants.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, PASS2, RECIPIENT, newWallet } from "./helpers/util.ts";

const FOREIGN = { I: ("0x" + "11".repeat(16)) as Hex, root: ("0x" + "22".repeat(32)) as Hex };
const UPDATE = "Update to PQ Wallet v1.2.1 before sending this rotation.";
const UNDERPRICED = "preVerificationGas is not enough, required: 82685, got: 70000";

async function ready() {
  const net = new FakeNet();
  const w = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
  await w.createVault(PASS);
  const a = await w.createAccount("Main");
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
  await w.planRotation(a.id);
  await w.exportBackup(PASS2);
  const root = (w as any).s.data.accounts[0].keys.find((k: any) => k.status === "active").root.slice(2);
  const acct = net.accounts.get(getAddress(a.address) as Address)!;
  return { net, w, a, root, acct };
}

const signedCount = async (w: any, root: string) => Object.keys(((await w.s.leaves.load(root)).state?.signed) ?? {}).length;

function rejectRotation(net: FakeNet, message: string) {
  const leaves: number[] = [];
  const real = net.send.bind(net);
  net.send = async (op) => {
    const data = op.callData.toLowerCase();
    if (data.startsWith("0x15aaf972") || data.startsWith("0x44100591")) {
      leaves.push(Number((op.nonce >> 64n) & 0xffffffffn));
      throw new BundlerRejection(message, -32602);
    }
    return real(op);
  };
  return leaves;
}

it.each(["propose","cancel"] as const)("upgraded wallet can explicitly replace a stuck %s once", async kind => {
 const {net,w,a,root,acct}=await ready();
 if(kind==="cancel")acct.pending={...FOREIGN,executeAfter:net.now+3600};
 const real=net.send.bind(net);
 let rejected:number|null=null;
 net.send=async op=>{
  const d=op.callData.toLowerCase();
  if(d.startsWith("0x15aaf972")||d.startsWith("0x44100591")){
   const q=Number((op.nonce>>64n)&0xffffffffn);
   if(rejected===null)rejected=q;
   if(q===rejected)throw new BundlerRejection(UPDATE,-32602);
  }
  return real(op);
 };
 const go=(allowNewLeaf=false)=>kind==="propose"?w.executeRotation(a.id,{allowNewLeaf}):w.cancelRotation(a.id,{allowNewLeaf});
 const before=await signedCount(w,root);
 for(let i=0;i<4;i++)await expect(go()).rejects.toMatchObject({message:expect.stringMatching(/Update PQ Wallet/)});
 expect(await signedCount(w,root)).toBe(before+1);
 const done:any=await go(true);
 if(kind==="propose")expect(done.phase).toBe("proposed");
 else expect(done.status).toBe("included");
 expect(await signedCount(w,root)).toBe(before+2);
});
