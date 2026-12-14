/**
 * The playbooks Pulse starts with (Release 2, IR-2 and IR-3). Plain words, written for someone who has just been woken up.
 * `owner` says who usually does the step; `needsPin` marks a step that changes access or money, so the person doing it
 * needs their approval PIN in the app that does it (Pulse never does these for them).
 */
export interface PlaybookStep { text: string; owner: "lead" | "responder" | "analyst" | "engineer" | "anyone"; needsPin: boolean }
export interface PlaybookDefault { key: string; title: string; description: string; alertKinds: string[]; steps: PlaybookStep[] }

const s = (text: string, owner: PlaybookStep["owner"] = "responder", needsPin = false): PlaybookStep => ({ text, owner, needsPin });

const NOTIFY: PlaybookStep[] = [
  s("Decide with the lead whether personal data was, or may have been, seen by someone who shouldn't have. Write the decision and the reason on the incident.", "lead"),
  s("If it was: tell the Data Protection Commission without undue delay, and the people affected (Data Protection Act, 2012). Record who sent it and when.", "lead"),
  s("Check the contracts register: tell any partner or donor whose agreement needs notice within a set number of days.", "lead"),
  s("If children's photos or details are involved, bring in the safeguarding lead now and treat the incident as at least Sev 2.", "lead"),
];

export const DEFAULT_PLAYBOOKS: PlaybookDefault[] = [
  {
    key: "account-takeover",
    title: "Account takeover",
    description: "Someone else may be using a staff member's account.",
    alertKinds: ["account", "attack"],
    steps: [
      s("Confirm with the account owner by phone (not by message) that they did not do the suspicious activity."),
      s("Sign the person out of every YPF app.", "responder", true),
      s("Reset their sign-in: remove their authenticator and make them set it up again in person or on a video call.", "analyst"),
      s("If the account can approve or release money, freeze payouts until the finance lead agrees it is safe.", "responder", true),
      s("List what the account did since the first suspicious sign-in (exports, approvals, role changes) and put it on the timeline.", "analyst"),
      s("Check for the same pattern on other accounts from the same address or device.", "analyst"),
      ...NOTIFY,
      s("Tell the owner what happened in plain words and what to do next (new password everywhere they reuse it).", "lead"),
    ],
  },
  {
    key: "leaked-secret",
    title: "Leaked secret or key",
    description: "A password, key or token was found where it should not be (code, chat, a screenshot).",
    alertKinds: ["finding"],
    steps: [
      s("Work out what the secret opens and who could have seen it. Do not paste the secret anywhere.", "analyst"),
      s("Rotate it: create a new one and switch the service over. Note who rotated it and when (never the value).", "engineer"),
      s("Revoke the old one at the provider and check it no longer works.", "engineer"),
      s("Look in the provider's logs for use you do not recognise since it leaked.", "analyst"),
      s("Remove it from the code history and any shared place it was pasted.", "engineer"),
      s("Add a check so the same kind of leak is caught next time (a scan rule or a pre-commit check).", "engineer"),
    ],
  },
  {
    key: "data-exposure",
    title: "Data exposure",
    description: "Personal or confidential data may have been visible or taken.",
    alertKinds: ["integrity"],
    steps: [
      s("Stop the exposure: take the page, file or access away (a link switched off, a bucket made private).", "responder", true),
      s("Write down what was exposed, for whom, from when to when, and how many people.", "analyst"),
      s("Keep the evidence: save logs and screenshots on the incident before anything is cleaned up.", "analyst"),
      ...NOTIFY,
      s("Fix the cause and check from the outside that the data is no longer reachable.", "engineer"),
    ],
  },
  {
    key: "ransomware",
    title: "Ransomware or destructive malware",
    description: "Files are being locked or deleted, or a server is behaving as if taken over.",
    alertKinds: ["attack", "integrity"],
    steps: [
      s("Disconnect the affected machine or server from the network. Do not switch it off if you can avoid it.", "responder", true),
      s("Tell the lead now. Do not pay or contact the attackers.", "responder"),
      s("Check the latest backup is clean and untouched, and note when it was taken.", "engineer"),
      s("Find the way in (a phishing email, an old account, an open service) and close it.", "analyst"),
      s("Rebuild from a known good state and restore data from the backup. Record how long it took.", "engineer"),
      s("Change the passwords and keys that machine could reach.", "engineer"),
      ...NOTIFY,
    ],
  },
  {
    key: "lost-device",
    title: "Lost or stolen device",
    description: "A laptop or phone used for YPF work is missing.",
    alertKinds: ["device"],
    steps: [
      s("Mark the device as lost so its sessions end in every YPF app.", "responder", true),
      s("Ask the owner what was on it and whether the disk was encrypted and locked.", "analyst"),
      s("Change the owner's passwords and sign-in codes from another device.", "analyst"),
      s("If it held personal data and was not encrypted, treat it as a data exposure.", "lead"),
      s("Record the loss and, for a stolen device, whether a police report was made.", "analyst"),
    ],
  },
  {
    key: "malicious-insider",
    title: "Malicious insider",
    description: "Someone with legitimate access may be misusing it.",
    alertKinds: ["account"],
    steps: [
      s("Do not tell the person. Tell only the lead and keep the number of people who know small.", "responder"),
      s("Keep the evidence: audit trail extracts, exports and approvals, saved on the incident.", "analyst"),
      s("With the lead and HR, decide when and how to remove their access, so it happens all at once.", "lead"),
      s("Remove access in every YPF app and in outside services.", "responder", true),
      s("Check what they could reach and rotate the shared keys and passwords they could see.", "engineer"),
      ...NOTIFY,
    ],
  },
  {
    key: "service-outage",
    title: "Service outage",
    description: "An app or the API is down or very slow for staff or members.",
    alertKinds: ["service"],
    steps: [
      s("Post a short, plain update on the status page so staff stop asking.", "responder"),
      s("Check what changed just before it started (the latest release, a provider problem).", "engineer"),
      s("If a release caused it, roll back first and investigate afterwards.", "engineer"),
      s("When checks pass again, watch for ten minutes, then post that it is back.", "responder"),
      s("Record how long it lasted and who was affected, for the review.", "analyst"),
    ],
  },
  {
    key: "credit-run-out",
    title: "Credit or quota run out",
    description: "SMS, email or payment credit is empty, so sign-in codes or payslip messages are not arriving.",
    alertKinds: ["credit", "expiry"],
    steps: [
      s("Ask Finance to top up now, with the amount from the forecast. Pulse never buys anything.", "responder"),
      s("Post a status update if staff or members cannot sign in.", "responder"),
      s("When the balance is back, send a test message and confirm it arrives.", "engineer"),
      s("Record the top-up so the forecast starts from the right number.", "engineer"),
    ],
  },
  {
    key: "missed-backup",
    title: "Missed backup or job",
    description: "The nightly backup or an important scheduled job did not run.",
    alertKinds: ["backup", "job"],
    steps: [
      s("Check whether the job is still running or has failed, and read the error.", "engineer"),
      s("Run it by hand once the cause is fixed and confirm it finished.", "engineer"),
      s("For a backup: confirm the new backup exists and has a sensible size.", "engineer"),
      s("If more than one night was missed, tell the lead and plan a restore test this week.", "lead"),
    ],
  },
];
