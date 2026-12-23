# Desktop dictation latency

Keep microphone readiness separate from accepting a start request. Avoid loading a new local recognizer for every successful desktop recording.

## Integration order

1. Add a reusable desktop worker lifecycle. Verify that two takes use one recognizer but separate capture streams, audio buffers and recording limits. Keep terminal sessions single-use.
2. Use that lifecycle in Desktop RPC. Report recording only when the microphone opens. Check that a failed start, cancellation or late callback cannot affect the next take.

## Verification

- Run the voice worker, session and desktop RPC tests with fake devices. Check model integrity on every take, including after reuse.
- On a separate desktop instance, compare the first and next dictations. Verify partials, final text, cancellation, and that the microphone is released between takes. Do not infer hardware latency from fixture timings.
- Review the companion GPUI change separately. It handles the start indicator and repeated clicks without a new wire format.
