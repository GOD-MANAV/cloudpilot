import { ComputeManagementClient } from "@azure/arm-compute";
import { NetworkManagementClient } from "@azure/arm-network";
import { DefaultAzureCredential } from "@azure/identity";
import type { VmPowerState, VmStatus } from "@cloudpilot/shared";
import type { Config } from "./config.js";

/** Everything the control plane needs from Azure. Faked in tests. */
export interface VmController {
  status(): Promise<Omit<VmStatus, "agentHealthy">>;
  /** Ensure the public IP exists and is attached, then start. Does not wait for boot. */
  start(): Promise<void>;
  /** Deallocate (stops compute billing). Waits only when asked. */
  deallocate(wait?: boolean): Promise<void>;
  /** Create the public IP if it's gone, and attach it. Also works while the machine runs. */
  ensurePublicIp(): Promise<void>;
  /** Detach + delete the public IP (only valid while deallocated). Returns true if something was deleted. */
  releasePublicIp(): Promise<boolean>;
  /** Change size. VM must be deallocated. */
  resize(size: string): Promise<void>;
}

export function mapPowerState(codes: (string | undefined)[]): VmPowerState {
  const code = codes.find((c) => c?.startsWith("PowerState/"))?.slice("PowerState/".length);
  switch (code) {
    case "running":
    case "starting":
    case "stopping":
    case "deallocating":
    case "deallocated":
    case "stopped":
      return code;
    default:
      return "unknown";
  }
}

export class AzureVmController implements VmController {
  private readonly compute: ComputeManagementClient;
  private readonly network: NetworkManagementClient;

  constructor(private readonly cfg: Config) {
    const cred = new DefaultAzureCredential();
    this.compute = new ComputeManagementClient(cred, cfg.subscriptionId);
    this.network = new NetworkManagementClient(cred, cfg.subscriptionId);
  }

  async status() {
    const { resourceGroup: rg, vmName } = this.cfg;
    const [vm, iv] = await Promise.all([
      this.compute.virtualMachines.get(rg, vmName),
      this.compute.virtualMachines.instanceView(rg, vmName),
    ]);
    const statuses = iv.statuses ?? [];
    const power = mapPowerState(statuses.map((s) => s.code));
    const powerStatus = statuses.find((s) => s.code?.startsWith("PowerState/"));
    let publicIp: string | null = null;
    // The name comes back with every start, so it's known while the machine (and its IP) is off.
    let fqdn = `${this.cfg.dnsLabel}.${this.cfg.location}.cloudapp.azure.com`;
    try {
      const pip = await this.network.publicIPAddresses.get(rg, this.cfg.pipName);
      publicIp = pip.ipAddress ?? null;
      fqdn = pip.dnsSettings?.fqdn ?? fqdn;
    } catch {
      /* no IP while stopped */
    }
    return {
      power,
      size: vm.hardwareProfile?.vmSize ?? "unknown",
      region: vm.location,
      fqdn,
      publicIp,
      since: powerStatus?.time ? new Date(powerStatus.time).toISOString() : null,
    };
  }

  async ensurePublicIp() {
    const { resourceGroup: rg, pipName, nicName, location, dnsLabel } = this.cfg;
    const pip = await this.network.publicIPAddresses.beginCreateOrUpdateAndWait(rg, pipName, {
      location,
      sku: { name: "Standard" },
      publicIPAllocationMethod: "Static",
      dnsSettings: { domainNameLabel: dnsLabel },
      tags: { app: "cloudpilot" },
    });
    const nic = await this.network.networkInterfaces.get(rg, nicName);
    const ipc = nic.ipConfigurations?.[0];
    if (ipc && ipc.publicIPAddress?.id?.toLowerCase() !== pip.id?.toLowerCase()) {
      ipc.publicIPAddress = { id: pip.id };
      await this.network.networkInterfaces.beginCreateOrUpdateAndWait(rg, nicName, nic);
    }
  }

  async start() {
    await this.ensurePublicIp();
    const poller = await this.compute.virtualMachines.beginStart(this.cfg.resourceGroup, this.cfg.vmName);
    // Refusals (no capacity, quota, policy) usually come back within seconds; a good start
    // takes a minute or two, so wait briefly to report those instead of failing silently.
    const done = poller.pollUntilDone();
    done.catch((e) => console.error("VM start failed later", e));
    await Promise.race([done, new Promise((r) => setTimeout(r, 25_000))]);
  }

  async deallocate(wait = false) {
    const { resourceGroup: rg, vmName } = this.cfg;
    if (wait) await this.compute.virtualMachines.beginDeallocateAndWait(rg, vmName);
    else await this.compute.virtualMachines.beginDeallocate(rg, vmName);
  }

  async releasePublicIp() {
    const { resourceGroup: rg, pipName, nicName } = this.cfg;
    try {
      await this.network.publicIPAddresses.get(rg, pipName);
    } catch {
      return false;
    }
    const nic = await this.network.networkInterfaces.get(rg, nicName);
    const ipc = nic.ipConfigurations?.[0];
    if (ipc?.publicIPAddress) {
      ipc.publicIPAddress = undefined;
      await this.network.networkInterfaces.beginCreateOrUpdateAndWait(rg, nicName, nic);
    }
    await this.network.publicIPAddresses.beginDeleteAndWait(rg, pipName);
    return true;
  }

  async resize(size: string) {
    await this.compute.virtualMachines.beginUpdateAndWait(this.cfg.resourceGroup, this.cfg.vmName, {
      hardwareProfile: { vmSize: size },
    });
  }
}
