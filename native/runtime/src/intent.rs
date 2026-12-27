//! Decides what an utterance means before anything is interrupted: noise and echo are dropped,
//! a few plain commands are handled here, and everything else is a prompt for the agent.
//! Only whole short phrases are commands, so "stop the server" still reaches the agent.

const HANG_UP: &[&str] = &[
    "hang up",
    "end call",
    "end the call",
    "end the conversation",
    "goodbye",
    "good bye",
];
const STOP: &[&str] = &[
    "stop",
    "stop it",
    "stop that",
    "stop stop",
    "stop talking",
    "stop speaking",
    "be quiet",
    "quiet",
    "shut up",
    "enough",
    "that's enough",
    "wait",
    "hold on",
];
const SLEEP: &[&str] = &[
    "stop",
    "stop it",
    "stop that",
    "stop stop",
    "stop listening",
];
const NOISE: &[&str] = &[
    "um", "umm", "uh", "uhm", "erm", "er", "hm", "hmm", "mm", "mmm", "mhm", "mhn", "aha", "haha",
    "ah", "oh", "huh",
];
const LISTENING: &[&str] = &[
    "ok", "okay", "yeah", "yep", "right", "alright", "cool", "nice", "great", "thanks",
];
const LISTENING_PHRASES: &[&str] = &["i see", "got it", "makes sense", "thank you"];
const POLITE: &[&str] = &["please", "okay", "ok", "now", "thanks", "hey"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Intent {
    /// Not meant for the agent; whatever was going on continues.
    Ignore,
    Stop,
    HangUp,
    Prompt,
}

/// `busy`: a turn is running or a reply is being spoken. `spoken`: what the voice had said
/// when the user was heard, empty when it was silent.
pub fn classify(text: &str, busy: bool, spoken: &str) -> Intent {
    let words = words(text);
    if words.iter().all(|word| NOISE.contains(&word.as_str())) {
        return Intent::Ignore;
    }
    let command = strip(&words, POLITE);
    if just_said(&words, spoken) {
        return Intent::Ignore;
    }
    if HANG_UP.contains(&command.as_str()) {
        return Intent::HangUp;
    }
    if !busy {
        return Intent::Prompt;
    }
    if STOP.contains(&command.as_str()) {
        return Intent::Stop;
    }
    // "Yeah" after a question is an answer, not a listening noise.
    let asked = just_asked(spoken);
    let listening = words
        .iter()
        .all(|word| LISTENING.contains(&word.as_str()) || NOISE.contains(&word.as_str()))
        || LISTENING_PHRASES.contains(&strip(&words, NOISE).as_str());
    if (listening && !asked) || is_echo(&words, spoken, asked) {
        return Intent::Ignore;
    }
    Intent::Prompt
}

/// Whether the whole utterance sends a wake-word conversation back to standby.
pub fn sleeps(text: &str) -> bool {
    SLEEP.contains(&strip(&words(text), POLITE).as_str())
}

/// A command the voice itself spoke a moment ago. Commands are too short for `is_echo`.
fn just_said(heard: &[String], spoken: &str) -> bool {
    let command = strip(heard, POLITE);
    if !HANG_UP.contains(&command.as_str()) && !STOP.contains(&command.as_str()) {
        return false;
    }
    let spoken = words(spoken);
    // Playback runs on for a few words before the microphone reacts.
    let recent = spoken.len().saturating_sub(heard.len() + 3);
    spoken[recent..]
        .windows(heard.len())
        .any(|run| run == heard)
}

/// The voice asked something and has not finished another sentence since.
fn just_asked(spoken: &str) -> bool {
    spoken.rsplit_once('?').is_some_and(|(_, after)| {
        !after.split_whitespace().any(|word| {
            word.trim_end_matches(['"', '”', '\'', '’', ')'])
                .ends_with(['.', '!'])
        })
    })
}

/// The microphone heard the voice itself. Answers often reuse the words of a question, so a
/// longer match is needed after one.
fn is_echo(heard: &[String], spoken: &str, asked: bool) -> bool {
    if heard.len() < if asked { 7 } else { 4 } {
        return false;
    }
    let spoken = words(spoken);
    if spoken.windows(heard.len()).any(|run| run == heard) {
        return true;
    }
    // Recognition garbles echo, so accept a near match when most word triples also match.
    let known = heard.iter().filter(|word| spoken.contains(word)).count();
    let runs = heard
        .windows(3)
        .filter(|run| spoken.windows(3).any(|said| said == *run))
        .count();
    heard.len() >= 6 && known * 10 >= heard.len() * 8 && runs * 2 >= heard.len() - 2
}

fn words(text: &str) -> Vec<String> {
    text.to_lowercase()
        .replace('’', "'")
        .split(|c: char| !(c.is_alphanumeric() || c == '\''))
        .filter(|word| !word.is_empty())
        .map(str::to_owned)
        .collect()
}

/// The phrase without padding words at either end.
fn strip(words: &[String], padding: &[&str]) -> String {
    let padded = |word: &String| padding.contains(&word.as_str());
    let start = words.iter().take_while(|word| padded(word)).count();
    let end = words[start..]
        .iter()
        .rev()
        .take_while(|word| padded(word))
        .count();
    words[start..words.len() - end].join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn listening_noises_do_not_interrupt_but_answers_do() {
        let talk = "The parser drops the last token.";
        for text in [
            "Mhm.",
            "Mhn",
            "Aha",
            "Uh-huh.",
            "Um",
            "Okay.",
            "Yeah, right.",
            "I see.",
            "uh, got it",
        ] {
            assert_eq!(classify(text, true, talk), Intent::Ignore, "{text}");
        }
        let question = "Should I fix it now?";
        for text in ["Okay.", "Yeah.", "Yes.", "No."] {
            assert_eq!(classify(text, true, question), Intent::Prompt, "{text}");
        }
        assert_eq!(classify("Um.", true, question), Intent::Ignore);
        let later = "Should I fix it? I can also add a test. It is short";
        assert_eq!(classify("Okay.", true, later), Intent::Ignore);
        let quoted = "Should I fix it? The log says \"done.\"";
        assert_eq!(classify("Okay.", true, quoted), Intent::Ignore);
        assert_eq!(
            classify("Okay.", true, "Should I fix it? I can also"),
            Intent::Prompt
        );
        assert_eq!(classify("Yes.", true, talk), Intent::Prompt);
        assert_eq!(classify("Okay.", false, ""), Intent::Prompt);
    }

    #[test]
    fn only_whole_phrases_are_commands() {
        assert_eq!(classify("Okay, stop.", true, ""), Intent::Stop);
        assert_eq!(classify("Be quiet, please.", true, ""), Intent::Stop);
        // Nothing to stop here, so the agent decides what was meant.
        assert_eq!(classify("Stop.", false, ""), Intent::Prompt);
        assert_eq!(classify("Hang up.", false, ""), Intent::HangUp);
        for text in [
            "Stop the server when the tests pass.",
            "Wait for the build.",
            "Add a hang up button.",
        ] {
            assert_eq!(classify(text, true, ""), Intent::Prompt, "{text}");
        }
    }

    #[test]
    fn the_voice_cannot_give_itself_commands() {
        for (text, talk) in [
            ("Goodbye.", "It is all done. Goodbye."),
            (
                "Okay, end the conversation.",
                "Okay, end the conversation when you",
            ),
            ("Stop.", "It runs until you say stop."),
        ] {
            assert_eq!(classify(text, true, talk), Intent::Ignore, "{text}");
        }
        let earlier = "You can say stop at any time while I read the whole list.";
        assert_eq!(classify("Stop.", true, earlier), Intent::Stop);
        assert_eq!(classify("Hang up.", true, earlier), Intent::HangUp);
    }

    #[test]
    fn the_voice_heard_through_the_microphone_is_ignored() {
        let talk = "The token expires before the test checks it, so the login fails.";
        for text in [
            "token expires before the test",
            "the token expires before a test checks it so",
        ] {
            assert_eq!(classify(text, true, talk), Intent::Ignore, "{text}");
        }
        for text in [
            "The login fails.",
            "Why does the token expire before the test?",
        ] {
            assert_eq!(classify(text, true, talk), Intent::Prompt, "{text}");
        }
        let question = "Should I run the unit tests or build the package?";
        assert_eq!(
            classify("Run the unit tests.", true, question),
            Intent::Prompt
        );
        assert_eq!(
            classify("token expires before the test", true, ""),
            Intent::Prompt
        );
    }
}
