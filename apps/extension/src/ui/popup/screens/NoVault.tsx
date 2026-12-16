import { openFullPage } from "../../api";
import { Logo } from "../../components/Logo";
import { Button } from "../../components/ui";

export function NoVault() {
  return (
    <div className="app center hero-pop screen">
      <div className="glow" />
      <Logo size={72} spin />
      <h1 className="title">QMS Quantum Wallet</h1>
      <p className="lead">A smart-account wallet secured by post-quantum LMS signatures.</p>
      <Button icon="plus" onClick={() => openFullPage()} data-testid="setup">Set up wallet</Button>
      <Button variant="ghost" icon="upload" onClick={() => openFullPage("#restore")}>Restore from backup</Button>
    </div>
  );
}
