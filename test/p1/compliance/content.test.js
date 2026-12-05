// PRD 4.10: what a DM may say, checked when it is saved and again after its variables are filled.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DISCLOSURE_LINE, checkContent, checkPublicReply, fillTemplate, linksIn, readable, urlsIn, withDisclosure } from '../../../src/modules/compliance/content.js';
import { BASE_WORDS, hasNegativeIntent, isOptOut, isStart, isTooShort, normalizeWord, wantsHuman } from '../../../src/modules/compliance/words.js';

const reasons = (input) => checkContent(input).map((p) => p.reason);

test('C-34: 400 Devanagari characters is 1,200 bytes and refused', () => {
  assert.deepEqual(reasons({ text: 'क'.repeat(400) }), ['content.too_long']);
});

test('the text limit is 1000 bytes exactly', () => {
  assert.deepEqual(reasons({ text: 'a'.repeat(1000) }), []);
  assert.deepEqual(reasons({ text: 'a'.repeat(1001) }), ['content.too_long']);
  assert.deepEqual(reasons({ text: 'क'.repeat(333) }), [], '999 bytes');
  assert.deepEqual(reasons({ text: 'क'.repeat(334) }), ['content.too_long'], '1,002 bytes');
});

test('with a button, 640 characters is the limit, and 1000 bytes still applies', () => {
  assert.deepEqual(reasons({ text: 'a'.repeat(640), buttonTitle: 'Go' }), []);
  assert.deepEqual(reasons({ text: 'a'.repeat(641), buttonTitle: 'Go' }), ['content.too_long']);
  assert.deepEqual(reasons({ text: 'क'.repeat(400), buttonTitle: 'Go' }), ['content.too_long']);
  assert.deepEqual(reasons({ text: 'a'.repeat(641), buttonTitle: '' }), [], 'no button: only the byte limit');
});

test('a button title is at most 20 characters, counted as characters', () => {
  assert.deepEqual(reasons({ text: 'x', buttonTitle: 'a'.repeat(20) }), []);
  assert.deepEqual(reasons({ text: 'x', buttonTitle: 'a'.repeat(21) }), ['content.button_title']);
  assert.deepEqual(reasons({ text: 'x', buttonTitle: '🔥'.repeat(20) }), [], 'an emoji is one character');
});

test('quick replies: 13 of up to 20 characters', () => {
  const reply = (title = 'ok') => ({ title, payload: 'p' });
  assert.deepEqual(reasons({ text: 'x', quickReplies: Array.from({ length: 13 }, () => reply()) }), []);
  assert.deepEqual(reasons({ text: 'x', quickReplies: Array.from({ length: 14 }, () => reply()) }), ['content.too_long']);
  assert.deepEqual(reasons({ text: 'x', quickReplies: [reply('a'.repeat(21))] }), ['content.button_title']);
});

test('C-35: asking for an OTP, card or identity number is refused, in English, Hinglish and Hindi', () => {
  for (const text of ['OTP bhejiye', 'Share the otp please', 'Send your CVV', 'your UPI PIN', 'Enter your password', 'aadhaar number bhejo', 'Aadhar card', 'your PAN card', 'share PAN', 'card number batao', 'debit card details', 'bank account number', 'IFSC code', 'ओटीपी भेजिए', 'सीवीवी', 'यूपीआई पिन', 'पासवर्ड बताइए', 'आधार नंबर', 'पैन कार्ड', 'कार्ड नंबर', 'खाता संख्या']) {
    assert.deepEqual(reasons({ text }), ['content.financial_request'], text);
  }
});

test('words that only look like a financial request are allowed', () => {
  for (const text of ['Pin code bhejiye for delivery', 'Non-stick frying pan, ₹499', 'Cotton top', 'Topper', 'आधार पर छूट', 'We accept every card']) {
    assert.deepEqual(reasons({ text }), [], text);
  }
});

test('C-37: only {first_name} and {url} are variables', () => {
  assert.deepEqual(reasons({ text: 'Hi {first_name}, see {url}' }), []);
  assert.deepEqual(reasons({ text: 'Hi {username}' }), ['content.bad_variable']);
  assert.deepEqual(reasons({ text: 'Hi {First_Name}' }), ['content.bad_variable']);
  assert.deepEqual(reasons({ text: 'Hi {constructor}' }), ['content.bad_variable']);
  assert.deepEqual(reasons({ text: 'Hi {__proto__}' }), ['content.bad_variable']);
  assert.deepEqual(reasons({ text: 'Hi {नाम}' }), ['content.bad_variable']);
  assert.deepEqual(reasons({ text: 'Hi {first name}' }), ['content.bad_variable']);
});

test('after filling, no variable may be left', () => {
  assert.deepEqual(reasons({ text: 'Hi {first_name}', filled: true }), ['content.bad_variable']);
  assert.deepEqual(reasons({ text: 'Hi Asha', filled: true }), []);
});

test('C-36: a message over the limit only after {url} is filled is caught at send', () => {
  const template = `${'a'.repeat(990)} {url}`;
  assert.deepEqual(reasons({ text: template }), []);
  assert.deepEqual(reasons({ text: fillTemplate(template, { url: 'https://example.test/abc' }), filled: true }), ['content.too_long']);
});

test('C-58: Bhava\'s name, links and handles can\'t be in a DM', () => {
  for (const text of ['Get yours on Bhava', 'Powered by Bhava', 'made with bhava', 'Visit bhava.app/x', 'www.bhava.in', 'follow @bhava', 'via Bhava', 'Download the Bhava app']) {
    assert.deepEqual(reasons({ text }), ['content.bhava_promo'], text);
  }
  assert.deepEqual(reasons({ text: 'Hi', buttonTitle: 'Open on Bhava' }), ['content.bhava_promo']);
  assert.deepEqual(reasons({ text: 'Hi', quickReplies: [{ title: 'Bhava app', payload: 'x' }] }), ['content.bhava_promo']);
  assert.deepEqual(reasons({ text: 'Hi', url: 'https://store.bhava.app/x' }), ['content.bhava_promo']);
  assert.deepEqual(reasons({ text: 'Hi', url: 'https://getbhava.in/' }), ['content.bhava_promo']);
});

test('a seller\'s own page on the neutral domain is theirs, even if that domain carries the platform\'s name', () => {
  assert.deepEqual(reasons({ text: 'Hi', url: 'https://kesar.bhava.app/r/x', ownDomain: 'bhava.app' }), []);
  assert.deepEqual(reasons({ text: 'See https://kesar.bhava.app/r/x today', ownDomain: 'bhava.app' }), []);
  assert.deepEqual(reasons({ text: 'Hi', url: 'https://kesar.bhava.app/r/x' }), ['content.bhava_promo']);
  assert.deepEqual(reasons({ text: 'See bhava.app for more', ownDomain: 'bhava.app' }), ['content.bhava_promo'], 'naming it outside a seller link is still promotion');
  assert.deepEqual(reasons({ text: 'Hi', url: 'https://getbhava.in/x', ownDomain: 'bhava.app' }), ['content.bhava_promo']);
});

test('C-61: "bhav" and "bhava" as ordinary words are allowed', () => {
  for (const text of ['Aaj ka bhav ₹499', 'kya bhava hai', 'Sahi bhava mein milega', 'Bhavana ke liye']) {
    assert.deepEqual(reasons({ text }), [], text);
  }
  assert.deepEqual(reasons({ text: 'Hi', url: 'https://shop-a.bhavya.test/' }), []);
});

test('C-60: the disclosure names nobody and counts toward the limit', () => {
  assert.doesNotMatch(DISCLOSURE_LINE, /bhava/i);
  assert.ok(withDisclosure('Hello').endsWith(DISCLOSURE_LINE));
  assert.deepEqual(reasons({ text: withDisclosure('a'.repeat(990)), filled: true }), ['content.too_long']);
});

test('a template fills its variables once, and a name can\'t smuggle one in', () => {
  assert.equal(fillTemplate('Hi {first_name}', { firstName: '{url}', url: 'https://x.test' }), 'Hi {url}');
  assert.equal(fillTemplate('{first_name}!', {}), '!');
});

test('a public reply is short, and has no link, phone number or price', () => {
  assert.deepEqual(checkPublicReply('Thanks, check your DMs!'), []);
  assert.deepEqual(checkPublicReply('a'.repeat(151)).map((p) => p.reason), ['content.too_long']);
  assert.deepEqual(checkPublicReply('see https://x.test').map((p) => p.reason), ['link.not_allowlisted']);
  assert.equal(checkPublicReply('Call 9876543210').length, 1);
  assert.equal(checkPublicReply('Only ₹499').length, 1);
});

test('links written in the text are found, without their trailing punctuation', () => {
  assert.deepEqual(urlsIn('See https://a.test/x, or (http://b.test). Thanks'), ['https://a.test/x', 'http://b.test']);
});

test('C-22, C-23: an opt-out is the whole message, in any case and with any spacing', () => {
  for (const text of ['STOP', 'stop', ' stop ', 'Unsubscribe', 'BAND KARO', 'band  karo', 'mat bhejo', 'बंद करो']) assert.equal(isOptOut(text), true, text);
  for (const text of ['please don\'t stop', 'stop it now', 'nonstop', 'stop.', 'Stop!!', 'बंद']) assert.equal(isOptOut(text), false, text);
  assert.equal(isOptOut('रोक दो'), false);
  assert.equal(isOptOut('रोक दो', ['रोक दो']), true, 'a word the business added');
});

test('START lifts an opt-out only when it is the whole message', () => {
  assert.equal(isStart('START'), true);
  assert.equal(isStart(' start '), true);
  assert.equal(isStart('start again please'), false);
});

test('C-28, C-29: complaints are negative even with the keyword in them', () => {
  for (const text of ['LINK? ordered last week, not received, fraud', 'price batao, ye fake hai kya', 'SCAM', 'paisa wapas karo', 'नकली माल', 'legal notice bhejunga', 'worst shop', 'order nahi mila']) {
    assert.equal(hasNegativeIntent(text), true, text);
  }
  for (const text of ['LINK please', 'price?', 'kitne ka hai', 'not bad', 'fakeer', 'refundable']) assert.equal(hasNegativeIntent(text), false, text);
});

test('C-30: an owner\'s word counts from then on, and it isn\'t a base word', () => {
  assert.equal(hasNegativeIntent('ye kharab hai'), false);
  assert.equal(hasNegativeIntent('ye kharab hai', ['kharab']), true);
  assert.equal(BASE_WORDS.negative.includes('kharab'), false);
});

test('a request for a human is found anywhere in the DM', () => {
  assert.equal(wantsHuman('human'), true);
  assert.equal(wantsHuman('I need a human please'), true);
  assert.equal(wantsHuman('customer care number?'), true);
  assert.equal(wantsHuman('humane treatment'), false);
});

test('emoji-only and one-character comments are too short', () => {
  for (const text of ['🔥', '🔥🔥🔥', 'a', ' ', '', '!!', '❤️']) assert.equal(isTooShort(text), true, JSON.stringify(text));
  for (const text of ['ok', 'दाम', 'hi 🔥']) assert.equal(isTooShort(text), false, text);
});

test('words are compared normalised', () => {
  assert.equal(normalizeWord('  Band   KARO '), 'band karo');
  assert.equal(normalizeWord('दाम'.normalize('NFD')), 'दाम'.normalize('NFC'));
});

test('PRD 4.8: every base complaint, abuse and fraud word is caught on its own inside a sentence', () => {
  // The base list is the floor a business can't remove words from: each one must work by itself, not only alongside its neighbours.
  const words = [
    'complaint', 'complaints', 'complain', 'complained', 'worst', 'pathetic', 'horrible', 'terrible', 'disgusting', 'useless', 'rubbish', 'garbage', 'waste of money',
    'idiot', 'stupid', 'fuck', 'fucking', 'shit', 'bastard', 'chutiya', 'bhosdike', 'madarchod', 'behenchod', 'harami', 'kamina', 'kutta',
    'scam', 'scammer', 'scammers', 'scamming', 'fraud', 'fraudster', 'fraudsters', 'fraudulent', 'fake', 'cheat', 'cheated', 'cheating', 'cheater', 'cheaters',
    'dhokha', 'dhoka', 'dhokebaaz', 'dhokhebaaz', 'dhokebaz', 'thagi', 'thag', 'farzi', 'nakli', 'chor', 'chori', 'loot', 'lootera', 'looters',
    'refund', 'refunds', 'money back', 'paisa wapas', 'paise wapas', 'paisa vapas', 'paise vapas', 'not received', 'never received', 'didn\'t receive',
    'did not receive', 'haven\'t received', 'have not received', 'not delivered', 'never delivered', 'never arrived', 'nahi mila', 'nahin mila', 'nhi mila',
    'nahi aaya', 'nahin aaya', 'nhi aaya', 'nahi aya', 'ghatiya', 'bekar', 'bekaar', 'bakwas', 'bakwaas', 'shikayat',
    'lawsuit', 'sue you', 'legal action', 'legal notice', 'lawyer', 'advocate', 'consumer court', 'consumer forum', 'police complaint', 'cyber cell', 'cyber crime', 'court case',
    'शिकायत', 'धोखा', 'धोखाधड़ी', 'ठगी', 'ठग', 'फर्जी', 'फ़र्ज़ी', 'नकली', 'चोर', 'लूट', 'रिफंड', 'पैसे वापस', 'पैसा वापस', 'नहीं मिला', 'नहीं आया', 'घटिया', 'बेकार', 'बकवास', 'कानूनी नोटिस', 'वकील', 'पुलिस', 'कोर्ट',
  ];
  for (const word of words) assert.equal(hasNegativeIntent(`LINK bhejo ${word} yaar`), true, word);
  assert.equal(BASE_WORDS.negative.every((w) => typeof w === 'string' && normalizeWord(w) !== ''), true, 'no blank word in the base list');
});

test('PRD 4.6, 6.4: every base opt-out and hand-off word works on its own', () => {
  for (const word of ['stop', 'unsubscribe', 'band karo', 'mat bhejo', 'बंद करो']) assert.equal(isOptOut(word.toUpperCase()), true, word);
  for (const word of ['human', 'agent', 'representative', 'real person', 'customer care', 'customer support', 'talk to someone', 'talk to owner', 'speak to someone', 'call me', 'insaan', 'owner se baat', 'baat karni hai', 'इंसान', 'मालिक से बात', 'बात करनी है']) {
    assert.equal(wantsHuman(`please ${word} now`), true, word);
  }
});

test('PRD 4.10: each rule says what is wrong, in the seller\'s words, against the field to fix', () => {
  assert.deepEqual(checkContent({ text: 'a'.repeat(1001) }), [{ reason: 'content.too_long', message: 'Keep the message to 1000 bytes. Hindi letters count as 3 each.', field: 'text' }]);
  assert.deepEqual(checkContent({ text: 'a'.repeat(641), buttonTitle: 'Buy' }), [{ reason: 'content.too_long', message: 'A message with a button can be at most 640 characters.', field: 'text' }]);
  assert.deepEqual(checkContent({ text: 'hi', buttonTitle: 'b'.repeat(21) }), [{ reason: 'content.button_title', message: 'Keep the button text to 20 characters.', field: 'buttonTitle' }]);
  assert.deepEqual(checkContent({ text: 'hi', quickReplies: Array.from({ length: 14 }, () => ({ title: 'ok' })) }), [{ reason: 'content.too_long', message: 'Use at most 13 quick replies.', field: 'quickReplies' }]);
  assert.deepEqual(checkContent({ text: 'hi', quickReplies: [{ title: 'q'.repeat(20) }, { title: 'q'.repeat(21) }] }), [{ reason: 'content.button_title', message: 'Keep each quick reply to 20 characters.', field: 'quickReplies.1' }]);
  assert.deepEqual(checkContent({ text: 'Hi {username}' }), [{ reason: 'content.bad_variable', message: '{username} can’t be used here. Use {first_name} or {url}.', field: 'text' }]);
  assert.deepEqual(checkContent({ text: 'Hi {first_name' }), [{ reason: 'content.bad_variable', message: 'Write variables with one { and one }, like {first_name} or {url}.', field: 'text' }]);
  assert.deepEqual(checkContent({ text: 'Send your OTP' }), [{ reason: 'content.financial_request', message: 'A message can’t ask for card, bank, OTP, password, Aadhaar or PAN details.', field: 'text' }]);
  assert.deepEqual(checkContent({ text: 'Shop on Bhava' }), [{ reason: 'content.bhava_promo', message: 'Messages can’t name or link to the platform that sends them.', field: 'text' }]);
  assert.deepEqual(checkContent(), []);
  assert.deepEqual(checkContent({ text: 'hi', quickReplies: [null, {}] }), [], 'a quick reply with no title has nothing to check');
});

test('PRD 4.10: a public reply is held to 150 characters exactly, and names no platform', () => {
  assert.deepEqual(checkPublicReply('a'.repeat(150)), []);
  assert.deepEqual(checkPublicReply('a'.repeat(151)), [{ reason: 'content.too_long', message: 'Keep a public reply to 150 characters.' }]);
  assert.deepEqual(checkPublicReply('Shop on Bhava'), [{ reason: 'content.bhava_promo', message: 'A public reply can’t name the platform.' }]);
  assert.deepEqual(checkPublicReply('Sent you a link at http://a.example'), [{ reason: 'link.not_allowlisted', message: 'A public reply can’t contain a link.' }]);
  assert.deepEqual(checkPublicReply('Call 98765 43210'), [{ reason: 'content.financial_request', message: 'A public reply can’t contain a phone number or a price.' }]);
});

test('PRD 4.9: phone numbers and prices are found in a public reply however they are written', () => {
  for (const text of ['Call 98765 43210', 'Call 98765-43210', 'Call +919876543210', 'Call ९८७६५४३२१०', 'Only 499 rupees', 'Rs 499', 'Rs. 499', 'INR 499', 'MRP 499', '499/-', 'price 499', 'price is 499', 'keemat hai 499', 'daam 499', '४९९ रुपये', 'just ₹499', '499 rupaye']) {
    assert.deepEqual(checkPublicReply(text).map((p) => p.reason), ['content.financial_request'], text);
  }
  for (const text of ['Size 8 is back', 'Check your DMs!', 'Top 10 picks for you']) assert.deepEqual(checkPublicReply(text), [], text);
});

test('PRD 4.10: every way of asking for card, bank or identity details is caught, and only as a whole word', () => {
  const asks = ['otp', 'O.T.P.', 'cvv', 'cvc', 'upi pin', 'atm pin', 'mpin', 'm-pin', 'password', 'passwords', 'passcode', 'net banking id', 'netbanking login', 'net banking details',
    'card number', 'credit card no.', 'debit card details', 'atm card num', 'card ka number', 'bank account number', 'a/c no', 'acct details', 'bank details', 'ifsc', 'khata number',
    'aadhaar', 'aadhar', 'adhaar', 'adhar card', 'pan card', 'pan number', 'pan details', 'your PAN', 'ओटीपी', 'सीवीवी', 'यूपीआई पिन', 'एटीएम पिन', 'पासवर्ड', 'आधार कार्ड', 'पैन नंबर', 'कार्ड का नंबर', 'खाता संख्या', 'बैंक खाता'];
  for (const ask of asks) assert.deepEqual(reasons({ text: `Please share ${ask} here` }), ['content.financial_request'], ask);
  for (const text of ['notpad sale', 'Model CVVX2 in stock', 'non-stick pan, 24 cm', 'pin code batao', 'cardholder gifts']) assert.deepEqual(reasons({ text }), [], text);
});

test('PRD 4.10: the platform\'s name is caught as a domain, handle, hashtag, spelled-out domain or a pointer to it', () => {
  const promos = [
    'bhava.app', 'www.getbhava.in', 'usebhavahq.co.in', 'trybhava.store',
    '@bhava', '@getbhava', '@bhava_hq', '@bhava.official', '@joinbhava', '@bhavaindia', '@use.bhava',
    'bhava dot app', 'bhava(dot)in', 'bhava [.] com', 'getbhava dot co', 'bhavahq (dot) io', 'bhava [dot] net', 'bhava dot org', 'bhava dot store', 'bhava dot shop', 'bhava dot link', 'bhava dot ai', 'bhava dot me', 'bhava dot to', 'bhava dot site',
    '#BhavaApp', '#getbhava', '#bhava_official', '#shopbhava', '#bhava.store', '#joinbhava', '#usebhava', '#trybhava', '#bhavaindia', '#bhava_shop',
    'on bhava', 'at bhava', 'with bhava', 'by bhava', 'via bhava', 'using bhava', 'try bhava', 'join bhava', 'from bhava', 'powered by bhava', 'made with bhava', 'built with bhava', 'built on bhava', 'sell on bhava', 'shop on bhava app', 'download bhava', 'install bhava',
    'bhava app', 'bhava-platform', 'bhava store  builder', 'bhava_hq', 'bhavapowered', 'Bhavaapp',
    'Bhava se kharido', 'bhava se khareedo', 'bhava pe order karo', 'bhava se mangao', 'bhava se mangwa lo', 'bhava par buy', 'bhava pr shop', 'bhava se download karo', 'bhava se install', 'bhava pe dekho', 'bhava pe milega', 'bhava pe available', 'bhava pe sell karo', 'bhava pe becho',
    'kharido bhava se', 'order karo bhava app pe',
    'Shop on Bhá̀va',
  ];
  for (const text of promos) assert.deepEqual(reasons({ text: `Hello, ${text} now` }), ['content.bhava_promo'], text);
  for (const text of ['sahi bhava pe milega', 'is bhava se kharido', '@xbhava', '@bhavaxindia', '#xbhava', 'bhavana', 'bhava ka mandi rate']) assert.deepEqual(reasons({ text }), [], text);
});

test('PRD 4.10: look-alike letters from other scripts read as the Latin ones', () => {
  const pairs = { а: 'a', А: 'A', ɑ: 'a', α: 'a', Α: 'A', в: 'b', В: 'B', Β: 'B', Ь: 'b', һ: 'h', Һ: 'H', Н: 'H', Η: 'H', ν: 'v', ѵ: 'v', Ѵ: 'V', о: 'o', О: 'O', ο: 'o', Ο: 'O', е: 'e', Е: 'E', с: 'c', С: 'C', р: 'p', Р: 'P', ρ: 'p', і: 'i', І: 'I', ј: 'j', х: 'x', Х: 'X', у: 'y', Т: 'T', М: 'M', К: 'K', ѕ: 's', Ѕ: 'S', ԁ: 'd', ɡ: 'g' };
  for (const [from, to] of Object.entries(pairs)) assert.equal(readable(`x${from}x`), `x${to}x`, from);
  assert.deepEqual(reasons({ text: 'Shop on Bhаvа' }), ['content.bhava_promo'], 'Cyrillic a');
});

test('PRD 4.10: a button link on the platform\'s domain is refused unless it is the seller\'s own page; an unreadable link is not the platform', () => {
  assert.deepEqual(reasons({ text: 'hi', url: 'https://getbhava.in/x' }), ['content.bhava_promo']);
  assert.deepEqual(reasons({ text: 'hi', url: 'https://bhava.store/p', ownDomain: 'BHAVA.store' }), [], 'the own domain itself, in any case');
  assert.deepEqual(reasons({ text: 'hi', url: 'https://shop1.bhava.store/p', ownDomain: 'bhava.store' }), []);
  assert.deepEqual(reasons({ text: 'hi', url: 'https://bhava.in-shop.example/x' }), [], 'only the platform\'s own host');
  assert.deepEqual(reasons({ text: 'hi', url: 'not a url', ownDomain: 'bhava.store' }), []);
  assert.deepEqual(reasons({ text: 'See https://bhava.store/p', ownDomain: 'bhava.store' }), [], 'a link written to the own page is not promotion');
});

test('PRD 4.11: links a buyer could tap are found with or without a scheme, without their trailing punctuation', () => {
  assert.deepEqual(linksIn('see http://a.example/x'), ['http://a.example/x']);
  assert.deepEqual(linksIn('(bit.ly/x),'), ['https://bit.ly/x']);
  assert.deepEqual(linksIn('go to x.co/abc'), ['https://x.co/abc']);
  assert.deepEqual(linksIn('mail me at a@b.example'), []);
});

test('fillTemplate fills only the two variables, and leaves a missing value blank', () => {
  assert.equal(fillTemplate('Hi {first_name}, {url} {username}'), 'Hi ,  {username}');
  assert.equal(fillTemplate('Hi {first_name}: {url}', { firstName: 'Asha', url: 'https://s.test/x' }), 'Hi Asha: https://s.test/x');
});
