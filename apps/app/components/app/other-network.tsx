"use client";

/** A link that names the network this page does not show: which one it is for, and the switch to it. */

import { ME_MAINNET } from "@tabai/shared";

import { networkCookieAssignment } from "../../src/dashboard/network";
import { Button } from "../ui/button";
import { Notice } from "./kit";

export function OtherNetwork({ chain, networkName, children }: { readonly chain: string; readonly networkName: string; readonly children: string }) {
  const target = chain === ME_MAINNET.chainId ? "mainnet" : "testnet";
  return (
    <Notice
      tone="pending"
      title={`This link is for ME Network ${target === "mainnet" ? "Mainnet" : "Testnet"}`}
      action={
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            document.cookie = networkCookieAssignment(target);
            window.location.reload();
          }}
        >
          Switch network
        </Button>
      }
    >
      You are on {networkName}. {children}
    </Notice>
  );
}
