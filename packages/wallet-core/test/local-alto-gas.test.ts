// Local-chain regression: Alto API v2 accepts the wallet's send, approve, swap, and a full rotation.
// Skipped unless LOCAL_ALTO=1 and the bundler answers on 127.0.0.1:4337.
import { describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { encodeFunctionData, parseEther } from "viem";
import { WalletCore } from "../src/wallet.ts";
import { RpcBundlerClient, RpcChainReader } from "../src/chain.ts";
import { MemoryStorage } from "../src/storage.ts";
import { defaultsMeetMinimums } from "../src/useropGas.ts";

const live = process.env.LOCAL_ALTO === "1";
const TOKEN = process.env.LOCAL_TOKEN ?? "";
const ROUTER = process.env.LOCAL_ROUTER ?? "";
const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const PASS = "orbit-Lantern-47-quiet-Harbor-x9";
const PASS2 = "violet Tundra 93 brisk Canyon!";

function fund(addr: string) {
  const env = { ...process.env, PATH: `${process.env.HOME}/.foundry/bin:${process.env.PATH}` };
  execSync(`cast send ${addr} --value 30ether --private-key ${KEY} --rpc-url http://127.0.0.1:8545`, { env, stdio: "ignore" });
  if (TOKEN) execSync(`cast send ${TOKEN} "transfer(address,uint256)" ${addr} ${parseEther("20")} --private-key ${KEY} --rpc-url http://127.0.0.1:8545`, { env, stdio: "ignore" });
}

describe.skipIf(!live)("local Alto API v2 gas", () => {
  it("defaults stay at or above the shared minimums", () => {
    expect(defaultsMeetMinimums()).toBe(true);
  });

  it("send, approve, swap, propose, and finalize are included", async () => {
    const bundler = new RpcBundlerClient("http://127.0.0.1:4337");
    const w = new WalletCore({ storage: new MemoryStorage(), chain: new RpcChainReader(process.env.LOCAL_RPC ?? "http://127.0.0.1:8546"), bundler, chainId: 19480, receiptPollMs: 200, receiptTimeoutMs: 20_000 });
    await w.createVault(PASS);
    const a = await w.createAccount("Main");
    fund(a.address);
    expect((await w.buildAndSend({ accountId: a.id, to: "0x00000000000000000000000000000000000000aa", valueWei: 1000n })).status).toBe("included");
    const approve = encodeFunctionData({ abi: [{ type: "function", name: "approve", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] }], functionName: "approve", args: [ROUTER as `0x${string}`, parseEther("5")] });
    expect((await w.buildAndSend({ accountId: a.id, to: TOKEN, data: approve, valueWei: 0n })).status).toBe("included");
    const swap = encodeFunctionData({ abi: [{ type: "function", name: "swapExactTokensForTokens", inputs: [{ type: "uint256" }, { type: "uint256" }, { type: "address[]" }, { type: "address" }, { type: "uint256" }], outputs: [{ type: "uint256[]" }] }], functionName: "swapExactTokensForTokens", args: [parseEther("1"), 0n, [TOKEN as `0x${string}`, TOKEN as `0x${string}`], a.address, 9999999999n] });
    expect((await w.buildAndSend({ accountId: a.id, to: ROUTER, data: swap, valueWei: 0n })).status).toBe("included");
    await w.planRotation(a.id);
    await w.exportBackup(PASS2);
    expect((await w.executeRotation(a.id)).phase).toBe("proposed");
    const env = { ...process.env, PATH: `${process.env.HOME}/.foundry/bin:${process.env.PATH}` };
    // Alto checks the rotation delay against the wall clock, so the warped chain time must not run ahead of it.
    const now = Math.floor(Date.now() / 1000);
    execSync(`cast rpc evm_setNextBlockTimestamp ${now} --rpc-url http://127.0.0.1:8545 && cast rpc evm_mine --rpc-url http://127.0.0.1:8545`, { env, stdio: "ignore" });
    expect((await w.executeRotation(a.id)).phase).toBe("finalized");
    expect((await new RpcChainReader("http://127.0.0.1:8545").accountState(a.address)).epoch).toBe(1n);
  }, 120_000);
});
