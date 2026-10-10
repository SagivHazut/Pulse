# Reply to App Review — Guideline 2.1, App Tracking Transparency

For the October 2026 message about build 1.0.0 (4). Attach the screen
recording, paste everything between the two lines into **Reply to App Review**,
and paste the same text into **App Review Information → Notes** so later
reviews have it too.

---

Hi,

Thanks for catching this. You were right: in build 4 the tracking prompt only appeared the first time a player tapped a "watch ad" button, so if you never tapped one you never saw it, and the ads SDK had already started before it.

I've fixed that in build 5. Now, on a fresh install, the App Tracking Transparency prompt appears as soon as the home screen opens, before the ads SDK starts or loads anything. Players in the EU and UK see Google's consent form first, followed straight away by the tracking prompt.

The attached recording, made on an iPhone, shows:
- deleting the app and installing build 5 fresh
- the tracking prompt appearing on the home screen before any ad loads
- choosing "Ask App Not to Track" and playing normally, then one optional rewarded ad

If you choose not to allow tracking, the game works exactly the same and ads are shown without the advertising identifier.

Thanks,
Sagiv
