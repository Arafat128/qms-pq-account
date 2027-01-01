// The extension shows the v1.2.1 update prompt when the bundler rejects a rotation, and a retry signs no new leaf.
import { describe, expect, it } from "vitest";
import { describeCoreError } from "../src/shared/coreErrors";
import { boot } from "./harness";
import { BundlerRejection } from "../../../packages/wallet-core/src/errors.ts";

const T = 120_000;

describe("rotation update prompt", () => {
  it("maps the bundler update error and an underpriced preVerificationGas error", () => {
    for (const detail of [
      "Update PQ Wallet to v1.2.1. The bundler rejected this key-rotation step (Update to PQ Wallet v1.2.1).",
      "preVerificationGas is not enough, required: 82685, got: 70000",
      "preVerificationGas is below the minimum: required 90000, given 70000",
    ]) {
      const mapped = describeCoreError("BUNDLER", detail);
      expect(mapped.code).toBe("WALLET_UPDATE_REQUIRED");
      expect(mapped.message).toMatch(/Update PQ Wallet to v1\.2\.1/);
    }
  });

  it("propose and cancel rejected by the bundler return the update prompt and do not sign again", async () => {
    const h: any = await boot();
    await h.setup();
    const gate = await h.call({ type: "executeRotation" });
    if (!gate.ok && gate.code === "BACKUP_REQUIRED") {
      await h.ok({ type: "exportBackup" });
      await h.ok({ type: "confirmBackup" });
    }
    const real = h.net.send.bind(h.net);
    const leaves: number[] = [];
    h.net.send = async (op: any) => {
      const data = String(op.callData).toLowerCase();
      if (data.startsWith("0x15aaf972") || data.startsWith("0x44100591")) {
        leaves.push(Number((op.nonce >> 64n) & 0xffffffffn));
        throw new BundlerRejection("preVerificationGas is below the minimum: required 90000, given 70000", -32602);
      }
      return real(op);
    };
    const proposed = await h.call({ type: "executeRotation" });
    expect(proposed.ok).toBe(false);
    expect(proposed.code).toBe("WALLET_UPDATE_REQUIRED");
    expect(proposed.error).toMatch(/Update PQ Wallet to v1\.2\.1/);
    const again = await h.call({ type: "executeRotation" });
    expect(again.code).toBe("WALLET_UPDATE_REQUIRED");
    expect(new Set(leaves).size).toBe(1);

    h.foreignPropose();
    const cancelled = await h.call({ type: "cancelRotation" });
    expect(cancelled.code).toBe("WALLET_UPDATE_REQUIRED");
    const cancelAgain = await h.call({ type: "cancelRotation" });
    expect(cancelAgain.code).toBe("WALLET_UPDATE_REQUIRED");
    const cancelLeaves = leaves.slice(2);
    expect(cancelLeaves.length).toBeGreaterThanOrEqual(2);
    expect(new Set(cancelLeaves).size).toBe(1);
  }, T);
});
