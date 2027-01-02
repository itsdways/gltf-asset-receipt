#!/usr/bin/env node
// @ts-nocheck
import { publishPackageReceipt, verifyPackageReceipt } from "./index.mjs";

const usage = "Usage: node src/cli.mjs <check|verify> FILE.gltf --receipt RECEIPT.json";

function parse(argv) {
  if (argv.length === 1 && argv[0] === "--help") return null;
  const [command, asset, ...rest] = argv;
  if (!["check", "verify"].includes(command) || !asset || asset.startsWith("--")) {
    throw new Error(usage);
  }
  let receiptPath;
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token === "--receipt") {
      if (receiptPath || !rest[i + 1] || rest[i + 1].startsWith("--")) {
        throw new Error("Specify one --receipt path");
      }
      receiptPath = rest[++i];
    } else {
      throw new Error("Unknown option " + token);
    }
  }
  if (!asset.toLowerCase().endsWith(".gltf")) {
    throw new Error(
      "This command accepts only a .gltf file. The GLB check/verify gate is a separate tool and is not modified by this module.",
    );
  }
  if (!receiptPath || !receiptPath.toLowerCase().endsWith(".json")) {
    throw new Error("Specify a .json receipt path");
  }
  return { command, asset, receiptPath };
}

function summary(receipt, receiptPath, action) {
  return {
    action,
    asset: receipt.asset.name,
    failures: receipt.failures.map((failure) => failure.code),
    receipt: receiptPath,
    sha256: receipt.asset.sha256 ?? null,
    status: receipt.status,
    symlinkCheck: receipt.limits.symlinkCheck,
    tool: "gltf-package-resource-receipt",
  };
}

try {
  const args = parse(process.argv.slice(2));
  if (!args) {
    console.log(usage);
  } else if (args.command === "check") {
    const receipt = await publishPackageReceipt(args.asset, args.receiptPath);
    console.log(JSON.stringify(summary(receipt, args.receiptPath, "written and read back")));
    process.exitCode = receipt.status === "pass" ? 0 : 1;
  } else {
    const receipt = await verifyPackageReceipt(args.asset, args.receiptPath);
    console.log(JSON.stringify(summary(receipt, args.receiptPath, "matched fresh inspection")));
    process.exitCode = receipt.status === "pass" ? 0 : 1;
  }
} catch (error) {
  console.error("Package receipt error: " + (error && error.message ? error.message : error));
  process.exitCode = 2;
}
