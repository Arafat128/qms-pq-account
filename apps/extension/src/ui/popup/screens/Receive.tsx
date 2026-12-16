import type { AccountView } from "../../../shared/messages";
import { addressUrl } from "../../../shared/constants";
import { Icon } from "../../components/Icon";
import { QrCode } from "../../components/QrCode";
import { AddressBlock, CopyButton, Notice } from "../../components/ui";
import type { Nav } from "../PopupApp";
import { ScreenHead } from "./Send";

export function Receive({ view, nav }: { view: AccountView | null; nav: Nav }) {
  return (
    <div className="screen stack">
      <ScreenHead title="Receive" onBack={() => nav({ name: "home" })} />
      {view && (
        <>
          <div className="qr-card" data-testid="qr">
            <QrCode value={view.address} size={176} />
            <strong>{view.label}</strong>
            <AddressBlock address={view.address} />
            <div className="btn-row">
              <CopyButton value={view.address} label="Copy address" />
              <a className="copy" href={addressUrl(view.address)} target="_blank" rel="noopener noreferrer"><Icon name="external" size={15} /><span>Explorer</span></a>
            </div>
          </div>
          <Notice tone="info" title="QMS Testnet 2 only">Send only QMS Testnet 2 (chain 19480) assets to this smart-account address.</Notice>
        </>
      )}
    </div>
  );
}
