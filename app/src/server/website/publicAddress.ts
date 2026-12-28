import dns from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";

/**
 * Which IP addresses the server may connect to when it reads a website a
 * person named: public ones only, so it can never be pointed at its own
 * network, the cloud's metadata address or the machine itself.
 */

const NOT_PUBLIC_IPV4: [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];
/** Inside 2000::/3, the only IPv6 range handed out for public use. */
const NOT_PUBLIC_IPV6: [string, number][] = [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
];

const notPublic4 = new BlockList();
for (const [net, prefix] of NOT_PUBLIC_IPV4) notPublic4.addSubnet(net, prefix, "ipv4");
const notPublic6 = new BlockList();
for (const [net, prefix] of NOT_PUBLIC_IPV6) notPublic6.addSubnet(net, prefix, "ipv6");
const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");

export function isPublicAddress(ip: string): boolean {
  // "fe80::1%eth0" names a network card of this machine.
  if (ip.includes("%")) return false;
  const family = isIP(ip);
  if (family === 4) return !notPublic4.check(ip, "ipv4");
  if (family === 6) return global6.check(ip, "ipv6") && !notPublic6.check(ip, "ipv6");
  return false;
}

/** The error code of a host that has an address which is not public. */
export const NOT_PUBLIC_CODE = "ERR_ADDRESS_NOT_PUBLIC";

/**
 * The `lookup` of an http(s) request. It asks for the host's addresses once
 * and hands back exactly the ones it checked, so the connection can't go to an
 * address a second lookup would have answered (DNS rebinding). One address
 * that is not public refuses the host. Node skips `lookup` when the host is
 * itself an IP address, which isOpenablePublicUrl refuses first.
 */
export const publicLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { all: true }, (error, addresses) => {
    if (error) return callback(error, []);
    if (!addresses.every(({ address }) => isPublicAddress(address))) {
      return callback(Object.assign(new Error("The host has an address that is not public"), { code: NOT_PUBLIC_CODE }), []);
    }
    const family = options.family === "IPv4" ? 4 : options.family === "IPv6" ? 6 : options.family;
    const wanted = family ? addresses.filter((entry) => entry.family === family) : addresses;
    if (wanted.length === 0) {
      return callback(Object.assign(new Error("The host has no address"), { code: "ENOTFOUND" }), []);
    }
    if (options.all) callback(null, wanted);
    else callback(null, wanted[0].address, wanted[0].family);
  });
};
