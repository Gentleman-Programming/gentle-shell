# LAN intercom: security boundary and feasibility

**Status: feasibility evidence, not a deployment guide.** A temporary adapter on the draft `gentle-shell serve` from [PR #3529](https://github.com/Gentleman-Programming/gentle-shell/pull/3529) listed a test listener and delivered one message over HTTPS between two physical hosts. Reuse the authenticated channel only if the intercom can remain separate from session control. The proposed use case is discussed in [RFC #3527](https://github.com/Gentleman-Programming/gentle-shell/issues/3527).

## What other people on the LAN can see

| Surface | Behavior at the pinned PR revision |
| --- | --- |
| UDP discovery | `serve` started outside loopback binds an IPv4 UDP responder to `0.0.0.0` on the server port. It does not broadcast an announcement at startup. A client can broadcast a discovery query; each reachable responder replies directly to that client without authentication. The reply includes the hostname, server ID, port, and TLS fingerprint when applicable, but no sessions or messages. Rate limits limit frequency, not visibility. |
| TCP identity | With UDP disabled, a client that can still reach the TCP port can request `/.well-known/gentle-shell` without credentials. The response includes the hostname, server ID, protocol, version, and TLS metadata. Turning off discovery does not turn off that endpoint. |
| Intercom messages | The proposed path is a direct authenticated HTTPS request to the selected host, followed by local intercom delivery. It does not broadcast messages or session lists. |

Network reachability and authorization are separate: an allowed IP can reach the service but must still authenticate and have the right permission. A credential is not a reason to expose the service to the whole subnet.

## What we tested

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
