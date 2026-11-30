# Extra acknowledgement during repeat confirmation

The scenario injected “I confirm” twice. The first confirmation opened the card dispute. Before the second confirmation was transcribed, the provider also reported “Okay” at 56,800 ms on its audio clock. The app displayed and answered that extra turn. The second confirmation appeared at 58,600 ms and received “Already confirmed” about the same case. The test failed because it expected that response to be the next chat turn.

This first recording contains provider event times and only the mute events after the final injected utterance. It cannot establish whether a local microphone interrupt preceded “Okay” or whether the provider produced that transcript without one. Future failure reports include fixture start and end times and observed local microphone interrupt requests alongside the provider events.
