# Google Play production access — answers

For the form Play shows after 14 days of closed testing. Based on the Testers
Community template, rewritten to describe what actually happened: Google
reviews these answers, and the template's version claims changes as already
made. Every change listed below is in versionCode 2.

**1. How did you recruit users for your closed test?**
We used a paid testing provider (Testers Community) to reach a broad group of
Android testers on different devices, alongside a Google Group for testers we
recruited ourselves.

**2. How easy was it to recruit testers?**
Easy.

**3. Describe the engagement you received from testers.**
Testers played both game modes across a range of devices and Android versions
over the 14 days, and sent a written report with their findings and
suggestions. No crashes or broken features were reported.

**4. Summarize the feedback you received, and how you collected it.**
We collected feedback through the provider's written report and direct
messages. Testers found the game stable on every device they tried. Their
suggestions were: an easy way to rate the app, a way to share it with friends,
and a richer store description. They also suggested longer-term ideas such as
leaderboards.

**5. Who is the intended audience?**
Casual puzzle players aged 13 and up who want a relaxing game for short breaks
or longer sessions, including people who play offline.

**6. How does your app provide value to users?**
Pulse Blocks is a free, offline-capable block puzzle with two modes (a pure
Classic mode and a Pulse mode with power-ups), no timers, unlockable themes and
block styles, achievements and daily rewards. Ads are optional and only shown
when the player chooses to watch one for a reward.

**7. How many installs do you expect in the first year?**
10K – 100K.

**8. What changes did you make based on what you learned?**
- Added "Rate Pulse Blocks" and "Share with a friend" to Settings.
- Rewrote the store description to be clearer and easier to find.
- Made dragging more precise: pieces now sit exactly under the finger and
  can't be taken over by an accidental second touch.
- Improved performance during combos and multi-line clears.
- Fixed a number of smaller issues found during testing (navigation back to a
  game in progress, notifications hidden behind dialogs, and progress
  preserved when resuming a game).

**9. How did you decide the app is ready for production?**
It ran without crashes for the whole test on every device testers used. We
fixed what testers and our own testing found, re-tested the release build, and
covered the game logic with over 400 automated tests.

**10. What did you do differently this time?**
This is our first release. We tested with a wider group of devices than we own
and added the features testers asked for before going to production.
