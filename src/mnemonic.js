// Fork-proof 12/24-word BIP-39 vault and XSalsa20 epoch key-wrapping so Master's devices breed one Channel without ever sharing a writer Hypercore.
import Hypercore from 'hypercore'
import hypercoreCrypto from 'hypercore-crypto'
import sodium from 'sodium-native'
import b4a from 'b4a'
import { sha256 } from './crypto-primitives.js'
import { HEX128, HEX144, HEX64 } from './protocol.js'

const WORDS = 'abandon ability able about above absent absorb abstract absurd abuse access accident account accuse achieve acid acoustic acquire across act action actor actress actual adapt add addict address adjust admit adult advance advice aerobic affair afford afraid again age agent agree ahead aim air airport aisle alarm album alcohol alert alien all alley allow almost alone alpha already also alter always amateur amazing among amount amused analyst anchor ancient anger angle angry animal ankle announce annual another answer antenna antique anxiety any apart apology appear apple approve april arch arctic area arena argue arm armed armor army around arrange arrest arrive arrow art artefact artist artwork ask aspect assault asset assist assume asthma athlete atom attack attend attitude attract auction audit august aunt author auto autumn average avocado avoid awake aware away awesome awful awkward axis baby bachelor bacon badge bag balance balcony ball bamboo banana banner bar barely bargain barrel base basic basket battle beach bean beauty because become beef before begin behave behind believe below belt bench benefit best betray better between beyond bicycle bid bike bind biology bird birth bitter black blade blame blanket blast bleak bless blind blood blossom blouse blue blur blush board boat body boil bomb bone bonus book boost border boring borrow boss bottom bounce box boy bracket brain brand brass brave bread breeze brick bridge brief bright bring brisk broccoli broken bronze broom brother brown brush bubble buddy budget buffalo build bulb bulk bullet bundle bunker burden burger burst bus business busy butter buyer buzz cabbage cabin cable cactus cage cake call calm camera camp can canal cancel candy cannon canoe canvas canyon capable capital captain car carbon card cargo carpet carry cart case cash casino castle casual cat catalog catch category cattle caught cause caution cave ceiling celery cement census century cereal certain chair chalk champion change chaos chapter charge chase chat cheap check cheese chef cherry chest chicken chief child chimney choice choose chronic chuckle chunk churn cigar cinnamon circle citizen city civil claim clap clarify claw clay clean clerk clever click client cliff climb clinic clip clock clog close cloth cloud clown club clump cluster clutch coach coast coconut code coffee coil coin collect color column combine come comfort comic common company concert conduct confirm congress connect consider control convince cook cool copper copy coral core corn correct cost cotton couch country couple course cousin cover coyote crack cradle craft cram crane crash crater crawl crazy cream credit creek crew cricket crime crisp critic crop cross crouch crowd crucial cruel cruise crumble crunch crush cry crystal cube culture cup cupboard curious current curtain curve cushion custom cute cycle dad damage damp dance danger daring dash daughter dawn day deal debate debris decade december decide decline decorate decrease deer defense define defy degree delay deliver demand demise denial dentist deny depart depend deposit depth deputy derive describe desert design desk despair destroy detail detect develop device devote diagram dial diamond diary dice diesel diet differ digital dignity dilemma dinner dinosaur direct dirt disagree discover disease dish dismiss disorder display distance divert divide divorce dizzy doctor document dog doll dolphin domain donate donkey donor door dose double dove draft dragon drama drastic draw dream dress drift drill drink drip drive drop drum dry duck dumb dune during dust dutch duty dwarf dynamic eager eagle early earn earth easily east easy echo ecology economy edge edit educate effort egg eight either elbow elder electric elegant element elephant elevator elite else embark embody embrace emerge emotion employ empower empty enable enact end endless endorse enemy energy enforce engage engine enhance enjoy enlist enough enrich enroll ensure enter entire entry envelope episode equal equip era erase erode erosion error erupt escape essay essence estate eternal ethics evidence evil evoke evolve exact example excess exchange excite exclude excuse execute exercise exhaust exhibit exile exist exit exotic expand expect expire explain expose express extend extra eye eyebrow fabric face faculty fade faint faith fall false fame family famous fan fancy fantasy farm fashion fat fatal father fatigue fault favorite feature february federal fee feed feel female fence festival fetch fever few fiber fiction field figure file film filter final find fine finger finish fire firm first fiscal fish fit fitness fix flag flame flash flat flavor flee flight flip float flock floor flower fluid flush fly foam focus fog foil fold follow food foot force forest forget fork fortune forum forward fossil foster found fox fragile frame frequent fresh friend fringe frog front frost frown frozen fruit fuel fun funny furnace fury future gadget gain galaxy gallery game gap garage garbage garden garlic garment gas gasp gate gather gauge gaze general genius genre gentle genuine gesture ghost giant gift giggle ginger giraffe girl give glad glance glare glass glide glimpse globe gloom glory glove glow glue goat goddess gold good goose gorilla gospel gossip govern gown grab grace grain grant grape grass gravity great green grid grief grit grocery group grow grunt guard guess guide guilt guitar gun gym habit hair half hammer hamster hand happy harbor hard harsh harvest hat have hawk hazard head health heart heavy hedgehog height hello helmet help hen hero hidden high hill hint hip hire history hobby hockey hold hole holiday hollow home honey hood hope horn horror horse hospital host hotel hour hover hub huge human humble humor hundred hungry hunt hurdle hurry hurt husband hybrid ice icon idea identify idle ignore ill illegal illness image imitate immense immune impact impose improve impulse inch include income increase index indicate indoor industry infant inflict inform inhale inherit initial inject injury inmate inner innocent input inquiry insane insect inside inspire install intact interest into invest invite involve iron island isolate issue item ivory jacket jaguar jar jazz jealous jeans jelly jewel job join joke journey joy judge juice jump jungle junior junk just kangaroo keen keep ketchup key kick kid kidney kind kingdom kiss kit kitchen kite kitten kiwi knee knife knock know lab label labor ladder lady lake lamp language laptop large later latin laugh laundry lava law lawn lawsuit layer lazy leader leaf learn leave lecture left leg legal legend leisure lemon lend length lens leopard lesson letter level liar liberty library license life lift light like limb limit link lion liquid list little live lizard load loan lobster local lock logic lonely long loop lottery loud lounge love loyal lucky luggage lumber lunar lunch luxury lyrics machine mad magic magnet maid mail main major make mammal man manage mandate mango mansion manual maple marble march margin marine market marriage mask mass master match material math matrix matter maximum maze meadow mean measure meat mechanic medal media melody melt member memory mention menu mercy merge merit merry mesh message metal method middle midnight milk million mimic mind minimum minor minute miracle mirror misery miss mistake mix mixed mixture mobile model modify mom moment monitor monkey monster month moon moral more morning mosquito mother motion motor mountain mouse move movie much muffin mule multiply muscle museum mushroom music must mutual myself mystery myth naive name napkin narrow nasty nation nature near neck need negative neglect neither nephew nerve nest net network neutral never news next nice night noble noise nominee noodle normal north nose notable note nothing notice novel now nuclear number nurse nut oak obey object oblige obscure observe obtain obvious occur ocean october odor off offer office often oil okay old olive olympic omit once one onion online only open opera opinion oppose option orange orbit orchard order ordinary organ orient original orphan ostrich other outdoor outer output outside oval oven over own owner oxygen oyster ozone pact paddle page pair palace palm panda panel panic panther paper parade parent park parrot party pass patch path patient patrol pattern pause pave payment peace peanut pear peasant pelican pen penalty pencil people pepper perfect permit person pet phone photo phrase physical piano picnic picture piece pig pigeon pill pilot pink pioneer pipe pistol pitch pizza place planet plastic plate play please pledge pluck plug plunge poem poet point polar pole police pond pony pool popular portion position possible post potato pottery poverty powder power practice praise predict prefer prepare present pretty prevent price pride primary print priority prison private prize problem process produce profit program project promote proof property prosper protect proud provide public pudding pull pulp pulse pumpkin punch pupil puppy purchase purity purpose purse push put puzzle pyramid quality quantum quarter question quick quit quiz quote rabbit raccoon race rack radar radio rail rain raise rally ramp ranch random range rapid rare rate rather raven raw razor ready real reason rebel rebuild recall receive recipe record recycle reduce reflect reform refuse region regret regular reject relax release relief rely remain remember remind remove render renew rent reopen repair repeat replace report require rescue resemble resist resource response result retire retreat return reunion reveal review reward rhythm rib ribbon rice rich ride ridge rifle right rigid ring riot ripple risk ritual rival river road roast robot robust rocket romance roof rookie room rose rotate rough round route royal rubber rude rug rule run runway rural sad saddle sadness safe sail salad salmon salon salt salute same sample sand satisfy satoshi sauce sausage save say scale scan scare scatter scene scheme school science scissors scorpion scout scrap screen script scrub sea search season seat second secret section security seed seek segment select sell seminar senior sense sentence series service session settle setup seven shadow shaft shallow share shed shell sheriff shield shift shine ship shiver shock shoe shoot shop short shoulder shove shrimp shrug shuffle shy sibling sick side siege sight sign silent silk silly silver similar simple since sing siren sister situate six size skate sketch ski skill skin skirt skull slab slam sleep slender slice slide slight slim slogan slot slow slush small smart smile smoke smooth snack snake snap sniff snow soap soccer social sock soda soft solar soldier solid solution solve someone song soon sorry sort soul sound soup source south space spare spatial spawn speak special speed spell spend sphere spice spider spike spin spirit split spoil sponsor spoon sport spot spray spread spring spy square squeeze squirrel stable stadium staff stage stairs stamp stand start state stay steak steel stem step stereo stick still sting stock stomach stone stool story stove strategy street strike strong struggle student stuff stumble style subject submit subway success such sudden suffer sugar suggest suit summer sun sunny sunset super supply supreme sure surface surge surprise surround survey suspect sustain swallow swamp swap swarm swear sweet swift swim swing switch sword symbol symptom syrup system table tackle tag tail talent talk tank tape target task taste tattoo taxi teach team tell ten tenant tennis tent term test text thank that theme then theory there they thing this thought three thrive throw thumb thunder ticket tide tiger tilt timber time tiny tip tired tissue title toast tobacco today toddler toe together toilet token tomato tomorrow tone tongue tonight tool tooth top topic topple torch tornado tortoise toss total tourist toward tower town toy track trade traffic tragic train transfer trap trash travel tray treat tree trend trial tribe trick trigger trim trip trophy trouble truck true truly trumpet trust truth try tube tuition tumble tuna tunnel turkey turn turtle twelve twenty twice twin twist two type typical ugly umbrella unable unaware uncle uncover under undo unfair unfold unhappy uniform unique unit universe unknown unlock until unusual unveil update upgrade uphold upon upper upset urban urge usage use used useful useless usual utility vacant vacuum vague valid valley valve van vanish vapor various vast vault vehicle velvet vendor venture venue verb verify version very vessel veteran viable vibrant vicious victory video view village vintage violin virtual virus visa visit visual vital vivid vocal voice void volcano volume vote voyage wage wagon wait walk wall walnut want warfare warm warrior wash wasp waste water wave way wealth weapon wear weasel weather web wedding weekend weird welcome west wet whale what wheat wheel when where whip whisper wide width wife wild will win window wine wing wink winner winter wire wisdom wise wish witness wolf woman wonder wood wool word work world worry worth wrap wreck wrestle wrist write wrong yard year yellow you young youth zebra zero zone zoo'.split(' ')
const INDEX = new Map(WORDS.map((w, i) => [w, i]))

function entropyToMnemonic (entropy) {
  if (entropy.byteLength !== 16 && entropy.byteLength !== 32) throw new Error('Entropy must be 16 or 32 bytes')
  const csBits = entropy.byteLength >> 2
  const sum = sha256(entropy)[0]
  let bits = ''
  for (let i = 0; i < entropy.byteLength; i++) bits += entropy[i].toString(2).padStart(8, '0')
  bits += sum.toString(2).padStart(8, '0').slice(0, csBits)
  const out = []
  for (let i = 0; i < bits.length; i += 11) out.push(WORDS[ parseInt(bits.slice(i, i + 11), 2) ])
  return out.join(' ')
}

export function generateMnemonic (wordCount = 12) {
  return entropyToMnemonic(hypercoreCrypto.randomBytes(wordCount === 24 ? 32 : 16))
}

export function normalizeMnemonic (phrase) {
  return String(phrase || '').trim().toLowerCase().split(/\s+/).filter(Boolean).join(' ')
}

export function validateMnemonic (phrase) {
  const list = normalizeMnemonic(phrase).split(' ')
  if (list.length !== 12 && list.length !== 24) return false
  let bits = ''
  for (const w of list) {
    const idx = INDEX.get(w)
    if (idx === undefined) return false
    bits += idx.toString(2).padStart(11, '0')
  }
  const entBits = list.length === 12 ? 128 : 256
  const csBits = entBits >> 5
  const ent = b4a.alloc(entBits >> 3)
  for (let i = 0; i < ent.byteLength; i++) ent[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2)
  const expected = sha256(ent)[0].toString(2).padStart(8, '0').slice(0, csBits)
  return bits.slice(entBits) === expected
}

// One-way 32-byte master seed derived from a validated 12/24-word BIP-39 recovery phrase.
// After initial show-once backup, devices keep only this derived seed (inside Keychain-wrapped vault.enc)
// and discard the 12 English words forever.
export function mnemonicToMasterSeed (phrase) {
  const mnemonic = normalizeMnemonic(phrase)
  if (!validateMnemonic(mnemonic)) throw new Error('Invalid 12- or 24-word recovery phrase')
  return sha256('peartube:mnemonic:v1:', mnemonic)
}

// Derives the deterministic genesis keypair, detached owner-claim signer, paid-epoch vault root,
// private account sync keys, and write-only sealed-box keypair from a 32-byte master seed (Buffer or 64-hex).
export function deriveIdentityFromSeed (seedInput) {
  let seedBuf = null
  if (typeof seedInput === 'string') {
    const clean = seedInput.trim().toLowerCase()
    if (!HEX64.test(clean)) throw new Error('Master seed must be 64 hex characters')
    seedBuf = b4a.from(clean, 'hex')
  } else if (seedInput && seedInput.byteLength === 32) {
    seedBuf = b4a.from(seedInput)
  } else {
    throw new Error('Master seed must be 32 bytes')
  }
  const masterSeed = b4a.from(seedBuf)
  const genesisKeyPair = hypercoreCrypto.keyPair(sha256('peartube:genesis:v1:', masterSeed))
  const channelKeyBuf = Hypercore.key({ version: 1, signers: [{ publicKey: genesisKeyPair.publicKey }] })
  const channelKey = b4a.toString(channelKeyBuf, 'hex')
  const ownerKeyPair = hypercoreCrypto.keyPair(sha256('peartube:owner:v1:', masterSeed))
  const ownerPublicKey = b4a.toString(ownerKeyPair.publicKey, 'hex')
  const epochRootKey = sha256('peartube:vault:v1:', masterSeed)
  const accountKeyPair = hypercoreCrypto.keyPair(sha256('peartube:account-genesis:v1:', masterSeed))
  const accountKeyBuf = Hypercore.key({ version: 1, signers: [{ publicKey: accountKeyPair.publicKey }] })
  const accountKey = b4a.toString(accountKeyBuf, 'hex')
  const accountEncryptionKey = sha256('peartube:account-enc:v1:', masterSeed)
  const accountAuthKey = sha256('peartube:account-auth:v1:', masterSeed)
  const sealSeed = sha256('peartube:seal:v1:', masterSeed)
  const sealPub = b4a.alloc(sodium.crypto_box_PUBLICKEYBYTES)
  const sealSec = b4a.alloc(sodium.crypto_box_SECRETKEYBYTES)
  sodium.crypto_box_seed_keypair(sealPub, sealSec, sealSeed)
  sodium.sodium_memzero(sealSeed)
  sodium.sodium_memzero(seedBuf)
  const sealKeyPair = { publicKey: sealPub, secretKey: sealSec }
  const sealPublicKey = b4a.toString(sealPub, 'hex')
  return {
    masterSeed,
    masterSeedHex () {
      return b4a.toString(masterSeed, 'hex')
    },
    genesisKeyPair,
    channelKey,
    ownerPublicKey,
    epochRootKey,
    accountKeyPair,
    accountKey,
    accountEncryptionKey,
    accountAuthKey,
    sealKeyPair,
    sealPublicKey,
    signClaim (targetChannelHex, writerHex) {
      const sig = b4a.alloc(sodium.crypto_sign_BYTES)
      sodium.crypto_sign_detached(sig, b4a.from(`peartube:claim:${targetChannelHex}:${writerHex}`), ownerKeyPair.secretKey)
      return b4a.toString(sig, 'hex')
    },
    epochKey (targetChannelHex, epoch) {
      return deriveEpochKey(epochRootKey, targetChannelHex, epoch)
    },
    zeroize () {
      for (const buf of [
        masterSeed,
        epochRootKey,
        accountEncryptionKey,
        accountAuthKey,
        genesisKeyPair.secretKey,
        ownerKeyPair.secretKey,
        accountKeyPair.secretKey,
        sealKeyPair.secretKey
      ]) {
        if (buf && buf.byteLength > 0) sodium.sodium_memzero(buf)
      }
    }
  }
}

// Derives identity deterministically from a validated 12/24-word recovery phrase without retaining the words.
export function deriveIdentity (phrase) {
  const seed = mnemonicToMasterSeed(phrase)
  try {
    return deriveIdentityFromSeed(seed)
  } finally {
    sodium.sodium_memzero(seed)
  }
}

export function generateRecoveryPhrase (wordCount = 12) {
  const mnemonic = generateMnemonic(wordCount)
  const derived = deriveIdentity(mnemonic)
  const channelKey = derived.channelKey
  const accountKey = derived.accountKey
  derived.zeroize()
  return { mnemonic, channelKey, accountKey }
}

export function sealForPublicKey (plaintext, sealPublicKeyHex) {
  const pubHex = String(sealPublicKeyHex || '').trim().toLowerCase()
  if (!HEX64.test(pubHex)) throw new Error('Invalid seal public key')
  const msg = typeof plaintext === 'string' ? b4a.from(plaintext) : plaintext
  const pk = b4a.from(pubHex, 'hex')
  const out = b4a.alloc(msg.byteLength + sodium.crypto_box_SEALBYTES)
  sodium.crypto_box_seal(out, msg, pk)
  return b4a.toString(out, 'hex')
}

export function unsealWithKeyPair (sealedHex, sealKeyPair) {
  if (typeof sealedHex !== 'string' || sealedHex.length < sodium.crypto_box_SEALBYTES * 2 || sealedHex.length % 2 !== 0) {
    return null
  }
  if (!/^[0-9a-f]+$/i.test(sealedHex)) return null
  if (!sealKeyPair?.publicKey || !sealKeyPair?.secretKey) return null
  const ct = b4a.from(sealedHex, 'hex')
  const out = b4a.alloc(ct.byteLength - sodium.crypto_box_SEALBYTES)
  return sodium.crypto_box_seal_open(out, ct, sealKeyPair.publicKey, sealKeyPair.secretKey) ? out : null
}

export function verifyClaim (channelHex, writerHex, ownerPubHex, sigHex) {
  if (!HEX64.test(channelHex) || !HEX64.test(writerHex) || !HEX64.test(ownerPubHex) || !HEX128.test(sigHex)) return false
  try {
    return sodium.crypto_sign_verify_detached(
      b4a.from(sigHex, 'hex'),
      b4a.from(`peartube:claim:${channelHex}:${writerHex}`),
      b4a.from(ownerPubHex, 'hex')
    )
  } catch {
    return false
  }
}

function deriveEpochKey (epochRootKey, channelHex, epoch) {
  return sha256('peartube:epoch:v1:', epochRootKey, ':', String(channelHex).toLowerCase(), ':', String(epoch))
}

export function wrapVideoKey (videoKey, epochKey) {
  const nonce = hypercoreCrypto.randomBytes(sodium.crypto_secretbox_NONCEBYTES)
  const box = b4a.alloc(videoKey.byteLength + sodium.crypto_secretbox_MACBYTES)
  sodium.crypto_secretbox_easy(box, videoKey, nonce, epochKey)
  return b4a.toString(b4a.concat([nonce, box]), 'hex')
}

export function unwrapVideoKey (wrappedHex, epochKey) {
  if (typeof wrappedHex !== 'string' || !HEX144.test(wrappedHex) || !epochKey || epochKey.byteLength !== 32) return null
  const raw = b4a.from(wrappedHex, 'hex')
  const nonce = raw.subarray(0, sodium.crypto_secretbox_NONCEBYTES)
  const box = raw.subarray(sodium.crypto_secretbox_NONCEBYTES)
  const out = b4a.alloc(box.byteLength - sodium.crypto_secretbox_MACBYTES)
  return sodium.crypto_secretbox_open_easy(out, box, nonce, epochKey) ? out : null
}

export function formatAccessUri (channelHex, epoch, epochKeyHex) {
  return `peartube://access/${String(channelHex).toLowerCase()}:${Number(epoch)}:${String(epochKeyHex).toLowerCase()}`
}

// The Rust port generates its fixtures from this.
export { entropyToMnemonic }
