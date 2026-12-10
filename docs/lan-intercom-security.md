# LAN intercom: security boundary and feasibility

**Status: verification evidence, not a deployment guide.** This page records two separate experiments. The [integrated-chain physical LAN run](#integrated-chain-physical-lan-run) exercised this repository's intercom bridge, remote send, and passive inbox between two physical hosts. The earlier [pre-chain probe](#pre-chain-probe-temporary-adapter-on-draft-3529) used a temporary adapter on the draft `gentle-shell serve` from [PR #3529](https://github.com/Gentleman-Programming/gentle-shell/pull/3529); it shaped the design but is not evidence for the chain. The proposed use case is discussed in [RFC #3527](https://github.com/Gentleman-Programming/gentle-shell/issues/3527).

## Integrated-chain physical LAN run

Code under test: commit `7a11ad284` of the intercom chain (bridge, peer config, pinned-TLS remote send, passive inbox, and local read). Hosts: `agent-dev` (192.168.200.10, Node v24.21.0) and `tars` (192.168.200.49, Node v24.14.1), each running its own bridge with pinned TLS on the fixed TCP port 8764, plus `agent-gentle` as a third party. All 25 checks passed, in both directions:

- **List:** over pinned TLS, the list showed only the activation that opted in.
- **Send and read:** a send was admitted (19 ms) and read once, through the explicit local read, as one `intercom-untrusted` batch.
- **Reply:** a reply in the opposite direction was admitted (35 ms).
- **Identity:** a send pinned to the wrong fingerprint returned `unreachable`, and the destination inbox stayed empty.
- **Authorization:** a token with only `sessions:read` returned `unauthorized`; an unknown activation returned `inactive`.
- **Silent peers:** a silent raw TCP peer and a peer that went silent after the TLS handshake were each cut off at about 1002-1030 ms with `timeoutMs` 1000.
- **No UDP:** `ss -ulpn` showed no UDP socket for the bridge process while TCP 8764 was listening.
- **Unlinked client:** a list with no token, a list with a fake token, and an unauthenticated POST each returned `401`; plain HTTP to the TLS port returned `400` `tls_required`.
- **Passive delivery:** the inbox counters read admits 2, admitted 1, drained 1; nothing was drained (0) before the explicit read.

The host firewall on `agent-gentle` admits only TCP 22 and 53317 inbound, so it took part only as a sender and third party, never as a receiver. The drivers that ran these checks were scratch scripts outside the repository; they are not committed.

## Pre-chain probe (temporary adapter on draft #3529)

The rest of this page records an earlier probe through a temporary adapter on the draft `serve` from PR #3529. It is not evidence for the intercom chain: it ran different code, before the chain existed.

### What other people on the LAN can see

| Surface | Behavior at the pinned PR revision |
| --- | --- |
| UDP discovery | `serve` started outside loopback binds an IPv4 UDP responder to `0.0.0.0` on the server port. It does not broadcast an announcement at startup. A client can broadcast a discovery query; each reachable responder replies directly to that client without authentication. The reply includes the hostname, server ID, port, and TLS fingerprint when applicable, but no sessions or messages. Rate limits limit frequency, not visibility. |
| TCP identity | With UDP disabled, a client that can still reach the TCP port can request `/.well-known/gentle-shell` without credentials. The response includes the hostname, server ID, protocol, version, and TLS metadata. Turning off discovery does not turn off that endpoint. |
| Intercom messages | The proposed path is a direct authenticated HTTPS request to the selected host, followed by local intercom delivery. It does not broadcast messages or session lists. |

Network reachability and authorization are separate: an allowed IP can reach the service but must still authenticate and have the right permission. A credential is not a reason to expose the service to the whole subnet.

### What the probe tested

- **Physical LAN, one direction:** A client on one Linux host connected over direct HTTPS to the temporary adapter on another. The receiving host's firewall already allowed that TCP port from the subnet; no firewall rules changed. SSH launched the test process but did not carry the HTTPS request.
- **Permission checks:** Missing credentials returned `401` and an unrelated scope returned `403` for both list and send. The test intercom credential could list the enabled listener and send to it, but could not access `/api/sessions` (`403`). The excluded listener was not listed, returned `404` when targeted, and received nothing. The enabled listener admitted the exact message once. The acknowledgement was not a session reply.
- **UDP isolation:** In a separate isolated comparison, the default server held the same-numbered UDP port; disabling its responder in a temporary patch left that port free. Unauthenticated `/api/sessions` returned `401` in both modes. The public TCP identity behavior above was checked in source, not exercised in that comparison.

These checks used test listeners, a fixture-controlled allowlist, and disposable credentials. They did not validate real session opt-in, passive delivery, bidirectional LAN replies, or every `serve` route. The physical LAN trial and the UDP-off check were separate experiments; neither validates a deployment on a shared LAN.

## Gates before shared-LAN use

- [ ] Default to explicit peer addresses and no UDP listener for intercom use. Verify the peer's server identity over a trusted channel; do not trust a fingerprint learned from anonymous discovery alone.
- [ ] Restrict incoming TCP to intended peers where practical. Review whether the public identity endpoint is needed in this mode and minimize exposed metadata. Do not use a subnet-wide allow rule as the deployment default.
- [ ] Require a revocable intercom-only permission for list and send. Verify that it gives no access to session operations, history, terminals, files, or administration. Scope limits supplement network controls; they do not replace them.
- [ ] List only opted-in active sessions. Bind delivery to the exact activation, recheck at admission, and reject closed, replaced, or revoked destinations. Do not trust a sender session ID asserted in a request.
- [ ] Prove with real sessions that remote messages do not start or steer a turn and cannot confer authority. Bound message size, rate, and queue; verify a reply as a separate send, not an acknowledgement.
- [ ] Repeat the HTTPS checks with discovery off, from both a linked and an unlinked host, and test replies in both directions before calling the feature ready.

Source at PR revision `859db2d04d5366e0bae085c5046759343e4e1bef`: [UDP responder](https://github.com/ismaelosuna7824/gentle-shell/blob/859db2d04d5366e0bae085c5046759343e4e1bef/lib/serve-discovery.ts#L82-L108), [public identity route](https://github.com/ismaelosuna7824/gentle-shell/blob/859db2d04d5366e0bae085c5046759343e4e1bef/lib/serve-server.ts#L674-L687), and [server startup](https://github.com/ismaelosuna7824/gentle-shell/blob/859db2d04d5366e0bae085c5046759343e4e1bef/lib/serve-server.ts#L1060-L1078).
