# What `job_stop` confirms

`job_stop` requests cancellation of a job or monitor owned by the current session. It waits up to two seconds for Pi's shell runner. If the runner has not ended, the tool reports the request and `job_list` shows `stopping`. The job still counts as running. When the runner ends, the status becomes `stopped`; an agent-requested stop does not send an exit notice.

`stopped` describes the runner, not every descendant. Pi attempts to kill the process group on Unix or the owned process tree on Windows. The runner does not confirm that a detached server is gone. If shutdown of a server matters, check the loopback listener you started and identified. Do not terminate an arbitrary process that happens to own the same port.
