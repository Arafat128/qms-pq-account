import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { refuseDeploy } from "./deploy-v24-factory.mjs";

const DEPLOYER = "0xf20070114B7aE0CbCe976a07924e746200d6492f";

describe("v2.4 factory deploy guards", () => {
  it("refuses any chain other than 19480", () => {
    assert.throws(() => refuseDeploy({ chainId: 1, from: DEPLOYER }), /chain id must be 19480/);
  });
  it("refuses the protected wallet", () => {
    assert.throws(() => refuseDeploy({ chainId: 19480, from: "0x2e664242BFcA7e86D9eC566d66b5240480e5b22D" }), /must never sign/);
  });
  it("refuses any account other than the deployer", () => {
    assert.throws(() => refuseDeploy({ chainId: 19480, from: "0x00000000000000000000000000000000000000aa" }), /only the testnet deployer/);
  });
  it("accepts the deployer on chain 19480", () => {
    refuseDeploy({ chainId: 19480, from: DEPLOYER });
  });
});
