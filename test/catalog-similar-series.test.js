import assert from 'node:assert/strict'
import { Agent, createServer } from 'node:http'
import test from 'node:test'
import { httpFetch } from '../src/external/http-client.js'
import { createSimilarEngine, rankSimilarCandidates } from '../src/external/similar.js'

// Recorded on 2026-12-05 from Cinemeta (v3-cinemeta.strem.io) and the Wikidata Query Service
// (v2), then trimmed to the fields the engine scores and to the requests these tests make.
// No live network.
const CASINO_ROYALE = 'tt0381061'
const QUANTUM_OF_SOLACE = 'tt0830515'
const SKYFALL = 'tt1074638'
const SPECTRE = 'tt2379713'
const NO_TIME_TO_DIE = 'tt2382320'
const FIGHT_CLUB = 'tt0137523'
const CRAIG_BOND = [CASINO_ROYALE, QUANTUM_OF_SOLACE, SKYFALL, SPECTRE, NO_TIME_TO_DIE]

// Wikidata film-series rows per seed: [IMDb ID, label, first release year, seed release year,
// credited cast shared with the seed]. Fight Club is in no film series (no rows).
const RECORDED_WIKIDATA = {
  tt0381061: [
    ['tt0830515', 'Quantum of Solace', 2008, 2006, 6],
    ['tt2379713', 'Spectre', 2015, 2006, 4],
    ['tt1074638', 'Skyfall', 2012, 2006, 3],
    ['tt0113189', 'GoldenEye', 1995, 2006, 3],
    ['tt2382320', 'No Time to Die', 2021, 2006, 2],
    ['tt0246460', 'Die Another Day', 2002, 2006, 2],
    ['tt0143145', 'The World Is Not Enough', 1999, 2006, 2],
    ['tt0120347', 'Tomorrow Never Dies', 1997, 2006, 2],
    ['tt0097742', 'Licence to Kill', 1989, 2006, 1],
    ['tt0093428', 'The Living Daylights', 1987, 2006, 1],
    ['tt0090264', 'A View to a Kill', 1985, 2006, 1],
    ['tt0086034', 'Octopussy', 1983, 2006, 1],
    ['tt0082398', 'For Your Eyes Only', 1981, 2006, 1],
    ['tt0079574', 'Moonraker', 1979, 2006, 1],
    ['tt0076752', 'The Spy Who Loved Me', 1977, 2006, 1],
    ['tt0062512', 'You Only Live Twice', 1967, 2006, 1],
    ['tt0058150', 'Goldfinger', 1964, 2006, 1],
    ['tt0086006', 'Never Say Never Again', 1983, 2006, 0],
    ['tt0071807', 'The Man with the Golden Gun', 1974, 2006, 0],
    ['tt0070328', 'Live and Let Die', 1973, 2006, 0],
    ['tt0066995', 'Diamonds Are Forever', 1971, 2006, 0],
    ['tt0064757', "On Her Majesty's Secret Service", 1969, 2006, 0],
    ['tt0061452', 'Casino Royale', 1967, 2006, 0],
    ['tt0059800', 'Thunderball', 1965, 2006, 0]
  ],
  tt1074638: [
    ['tt2379713', 'Spectre', 2015, 2012, 8],
    ['tt2382320', 'No Time to Die', 2021, 2012, 5],
    ['tt0830515', 'Quantum of Solace', 2008, 2012, 4],
    ['tt0381061', 'Casino Royale', 2006, 2012, 3],
    ['tt0246460', 'Die Another Day', 2002, 2012, 2],
    ['tt0143145', 'The World Is Not Enough', 1999, 2012, 2],
    ['tt0120347', 'Tomorrow Never Dies', 1997, 2012, 2],
    ['tt0113189', 'GoldenEye', 1995, 2012, 2],
    ['tt0097742', 'Licence to Kill', 1989, 2012, 1],
    ['tt0093428', 'The Living Daylights', 1987, 2012, 1],
    ['tt0090264', 'A View to a Kill', 1985, 2012, 1],
    ['tt0086034', 'Octopussy', 1983, 2012, 1],
    ['tt0082398', 'For Your Eyes Only', 1981, 2012, 1],
    ['tt0079574', 'Moonraker', 1979, 2012, 1],
    ['tt0076752', 'The Spy Who Loved Me', 1977, 2012, 1],
    ['tt0058150', 'Goldfinger', 1964, 2012, 1],
    ['tt0086006', 'Never Say Never Again', 1983, 2012, 0],
    ['tt0071807', 'The Man with the Golden Gun', 1974, 2012, 0],
    ['tt0070328', 'Live and Let Die', 1973, 2012, 0],
    ['tt0066995', 'Diamonds Are Forever', 1971, 2012, 0],
    ['tt0064757', "On Her Majesty's Secret Service", 1969, 2012, 0],
    ['tt0061452', 'Casino Royale', 1967, 2012, 0],
    ['tt0062512', 'You Only Live Twice', 1967, 2012, 0],
    ['tt0059800', 'Thunderball', 1965, 2012, 0]
  ],
  tt2382320: [
    ['tt2379713', 'Spectre', 2015, 2021, 7],
    ['tt1074638', 'Skyfall', 2012, 2021, 5],
    ['tt0830515', 'Quantum of Solace', 2008, 2021, 3],
    ['tt0381061', 'Casino Royale', 2006, 2021, 2],
    ['tt0246460', 'Die Another Day', 2002, 2021, 0],
    ['tt0143145', 'The World Is Not Enough', 1999, 2021, 0],
    ['tt0120347', 'Tomorrow Never Dies', 1997, 2021, 0],
    ['tt0113189', 'GoldenEye', 1995, 2021, 0],
    ['tt0097742', 'Licence to Kill', 1989, 2021, 0],
    ['tt0093428', 'The Living Daylights', 1987, 2021, 0],
    ['tt0090264', 'A View to a Kill', 1985, 2021, 0],
    ['tt0086006', 'Never Say Never Again', 1983, 2021, 0],
    ['tt0086034', 'Octopussy', 1983, 2021, 0],
    ['tt0082398', 'For Your Eyes Only', 1981, 2021, 0],
    ['tt0079574', 'Moonraker', 1979, 2021, 0],
    ['tt0076752', 'The Spy Who Loved Me', 1977, 2021, 0],
    ['tt0071807', 'The Man with the Golden Gun', 1974, 2021, 0],
    ['tt0070328', 'Live and Let Die', 1973, 2021, 0],
    ['tt0066995', 'Diamonds Are Forever', 1971, 2021, 0],
    ['tt0064757', "On Her Majesty's Secret Service", 1969, 2021, 0],
    ['tt0061452', 'Casino Royale', 1967, 2021, 0],
    ['tt0062512', 'You Only Live Twice', 1967, 2021, 0],
    ['tt0059800', 'Thunderball', 1965, 2021, 0],
    ['tt0058150', 'Goldfinger', 1964, 2021, 0]
  ]
}

// One Cinemeta response per line: `<path> <JSON body>`.
const RECORDED_CINEMETA = String.raw`
/catalog/movie/imdbRating/genre=Action.json {"metas":[{"imdb_id":"tt35856037","type":"movie","name":"Your Mother Your Mother Your Mother","releaseInfo":"2026","genres":["Action","Crime","Drama"],"cast":["Giancarlo Esposito","Mahershala Ali","John Cho"],"writer":["Bassam Tariq"],"director":["Bassam Tariq"],"country":"United Kingdom, United States","description":"Follows Latif, a devoutly religious hitman, who embarks on a"},{"imdb_id":"tt7526136","type":"movie","name":"Heart of the Beast","releaseInfo":"2026","imdbRating":"7.1","genres":["Action","Adventure","Drama"],"cast":["Brad Pitt","J.K. Simmons","Anna Lambe"],"writer":["Cameron Alexander"],"director":["David Ayer"],"country":"United States, New Zealand, Canada","description":"After a harrowing plane crash, Special Forces veteran James "},{"imdb_id":"tt36583977","type":"movie","name":"Forgotten Island","releaseInfo":"2026","imdbRating":"7.7","genres":["Animation","Action","Adventure"],"cast":["Dave Franco","Jenny Slate","Manny Jacinto"],"writer":["Joel Crawford","Januel P. Mercado"],"director":["Joel Crawford","Januel P. Mercado"],"country":"United States, Japan","description":"Two best friends become stranded on the mystical world of Na"},{"imdb_id":"tt28014327","type":"movie","name":"Mayday","releaseInfo":"2026","imdbRating":"6.8","genres":["Action","Adventure","Comedy"],"cast":["Ryan Reynolds","Kenneth Branagh","Marcin Dorocinski"],"writer":["John Francis Daley","Jonathan Goldstein"],"director":["John Francis Daley","Jonathan Goldstein"],"country":"United States","description":"Lieutenant Troy Brennan's reconnaissance mission over Soviet"},{"imdb_id":"tt32333324","type":"movie","name":"Batman: Knightfall - Part 1: Knightfall","releaseInfo":"2026","imdbRating":"7.8","genres":["Animation","Action","Adventure"],"cast":["Jeff Bennett","Luis Bermudez","Bruce Boxleitner"],"writer":["Jeremy Adams"],"director":["Jeff Wamester"],"country":"United States, South Korea","description":"When the mysterious behemoth known only as Bane frees Batman"},{"imdb_id":"tt27165187","type":"movie","name":"The End of Oak Street","releaseInfo":"2026","imdbRating":"6.5","genres":["Action","Adventure","Mystery"],"cast":["Anne Hathaway","Ewan McGregor","Maisy Stella"],"writer":["David Robert Mitchell"],"director":["David Robert Mitchell"],"country":"United States, Canada, Australia","description":"The Platt family bands together to navigate their new surrou"},{"imdb_id":"tt22084616","type":"movie","name":"Spider-Man: Brand New Day","releaseInfo":"2026","imdbRating":"8.0","genres":["Action","Adventure"],"cast":["Tom Holland","Zendaya","Mark Ruffalo"],"writer":["Chris McKenna","Erik Sommers","Stan Lee"],"director":["Destin Daniel Cretton"],"country":"United States, Canada, United Kingdom, Germany","description":"A forgotten Peter Parker lives alone as a full-time Spider-M"},{"imdb_id":"tt18259538","type":"movie","name":"Avatar Aang: The Last Airbender","releaseInfo":"2026","genres":["Animation","Action","Adventure"],"cast":["Eric Nam","Dave Bautista","Jessica Matten"],"writer":["Kenneth Lin","Michael Dante DiMartino","Tim Hedrick"],"director":["Steve Ahn","William Mata","Lauren Montgomery"],"country":"United States","description":"Avatar Aang, the world's last Airbender, learns of an ancien"},{"imdb_id":"tt27369017","type":"movie","name":"Hope","releaseInfo":"2026","imdbRating":"6.9","genres":["Action","Drama","Horror"],"cast":["Hwang Jung-min","Zo In-sung","Hoyeon"],"writer":["Na Hong-jin"],"director":["Na Hong-jin"],"country":"South Korea","description":"A mysterious discovery is made on the outskirts of the remot"},{"imdb_id":"tt33764258","type":"movie","name":"The Odyssey","releaseInfo":"2026","imdbRating":"8.4","genres":["Action","Adventure","Drama"],"cast":["Matt Damon","Tom Holland","Anne Hathaway"],"writer":["Christopher Nolan","Homer"],"director":["Christopher Nolan"],"country":"United Kingdom, United States, Canada, New Zealand, Iceland","description":"After the Trojan War, Odysseus faces a dangerous voyage back"},{"imdb_id":"tt33311069","type":"movie","name":"The Furious","releaseInfo":"2026","imdbRating":"7.2","genres":["Action","Crime","Thriller"],"cast":["Miao Xie","Joe Taslim","Enyou Yang"],"writer":["Tin Shu Mak","Zhilong Lei","Kwan-Sin Shum"],"director":["Kenji Tanigaki"],"country":"Hong Kong, China","description":"A father fights fiercely against ruthless kidnappers to save"},{"imdb_id":"tt15047880","type":"movie","name":"Disclosure Day","releaseInfo":"2026","imdbRating":"6.4","genres":["Action","Mystery","Sci-Fi"],"cast":["Emily Blunt","Josh O&apos;Connor","Colin Firth"],"writer":["David Koepp","Steven Spielberg"],"director":["Steven Spielberg"],"country":"United States, Canada, New Zealand, Japan","description":"If you found out we weren't alone, if someone showed you, pr"},{"imdb_id":"tt36042156","type":"movie","name":"The Punisher: One Last Kill","releaseInfo":"2026","genres":["Action","Adventure","Crime"],"cast":["Jon Bernthal","Chelsea Brea","Colton Hill"],"writer":["Jon Bernthal","Reinaldo Marcus Green"],"director":["Reinaldo Marcus Green"],"country":"United States","description":"As Frank Castle searches for meaning beyond revenge, an unex"},{"imdb_id":"tt27552099","type":"movie","name":"Mike & Nick & Nick & Alice","releaseInfo":"2026","imdbRating":"6.2","genres":["Action","Comedy","Crime"],"cast":["Vince Vaughn","James Marsden","Eiza González"],"writer":["BenDavid Grabinski"],"director":["BenDavid Grabinski"],"country":"United States","description":"Two friends navigate the dangerous world of organized crime,"},{"imdb_id":"tt32649961","type":"movie","name":"Blades of the Guardians","releaseInfo":"2026","imdbRating":"6.7","genres":["Action","Adventure","Drama"],"cast":["Jet Li","Tony Ka Fai Leung","Jing Wu"],"writer":["Tai-Lee Chan","Chao-Bin Su","Larry Yang"],"director":["Yuen Woo-Ping"],"country":"China, Hong Kong","description":"Dao Ma, a bounty hunter, takes a job to protect a man on the"},{"imdb_id":"tt1341338","type":"movie","name":"Good Luck, Have Fun, Don't Die","releaseInfo":"2026","imdbRating":"7.0","genres":["Action","Adventure","Comedy"],"cast":["Sam Rockwell","Juno Temple","Haley Lu Richardson"],"writer":["Matthew Robinson"],"director":["Gore Verbinski"],"country":"United States, Germany","description":"A \"Man From the Future\" arrives at a diner in Los Angeles wh"}]}
/catalog/movie/imdbRating/genre=Crime.json {"metas":[{"imdb_id":"tt14129116","type":"movie","name":"A Talent for Murder","releaseInfo":"2026","genres":["Biography","Crime","Drama"],"cast":["Olivia Cooke","Helen Mirren","Alden Ehrenreich"],"writer":["Joanna Murray-Smith"],"director":["Anton Corbijn"],"country":"Switzerland, Australia, Italy, United States, United Kingdom","description":"A mysterious young man from a New York publisher is sent to "},{"imdb_id":"tt35856037","type":"movie","name":"Your Mother Your Mother Your Mother","releaseInfo":"2026","genres":["Action","Crime","Drama"],"cast":["Giancarlo Esposito","Mahershala Ali","John Cho"],"writer":["Bassam Tariq"],"director":["Bassam Tariq"],"country":"United Kingdom, United States","description":"Follows Latif, a devoutly religious hitman, who embarks on a"},{"imdb_id":"tt34206385","type":"movie","name":"Primetime","releaseInfo":"2026","imdbRating":"7.0","genres":["Biography","Crime","Drama"],"cast":["Robert Pattinson","Merritt Wever","Skyler Gisondo"],"writer":["Ajon Singh","Luke Dittrich"],"director":["Lance Oppenheim"],"country":"United States","description":"In 2006, To Catch a Predator host Chris Hansen sets out to m"},{"imdb_id":"tt33311069","type":"movie","name":"The Furious","releaseInfo":"2026","imdbRating":"7.2","genres":["Action","Crime","Thriller"],"cast":["Miao Xie","Joe Taslim","Enyou Yang"],"writer":["Tin Shu Mak","Zhilong Lei","Kwan-Sin Shum"],"director":["Kenji Tanigaki"],"country":"Hong Kong, China","description":"A father fights fiercely against ruthless kidnappers to save"},{"imdb_id":"tt33365126","type":"movie","name":"Carolina Caroline","releaseInfo":"2026","imdbRating":"6.6","genres":["Crime","Drama","Romance"],"cast":["Samara Weaving","Kyle Gallner","Kyra Sedgwick"],"writer":["Tom Dean"],"director":["Adam Rehmeier"],"country":"United States","description":"A young woman joins a charming con man on the run, leaving a"},{"imdb_id":"tt30827810","type":"movie","name":"I Love Boosters","releaseInfo":"2026","imdbRating":"6.6","genres":["Adventure","Comedy","Crime"],"cast":["Keke Palmer","Taylour Paige","Naomi Ackie"],"writer":["Boots Riley"],"director":["Boots Riley"],"country":"United States","description":"A group of shoplifters take aim at a cutthroat fashion maven"},{"imdb_id":"tt33296751","type":"movie","name":"Tuner","releaseInfo":"2026","imdbRating":"7.2","genres":["Crime","Drama","Music"],"cast":["Leo Woodall","Dustin Hoffman","Alisen Richmond-Peck"],"writer":["Daniel Roher","Robert Ramsey"],"director":["Daniel Roher"],"country":"Canada, United States","description":"A talented piano tuner who suffers from hyperacusis discover"},{"imdb_id":"tt36042156","type":"movie","name":"The Punisher: One Last Kill","releaseInfo":"2026","genres":["Action","Adventure","Crime"],"cast":["Jon Bernthal","Chelsea Brea","Colton Hill"],"writer":["Jon Bernthal","Reinaldo Marcus Green"],"director":["Reinaldo Marcus Green"],"country":"United States","description":"As Frank Castle searches for meaning beyond revenge, an unex"},{"imdb_id":"tt27552099","type":"movie","name":"Mike & Nick & Nick & Alice","releaseInfo":"2026","imdbRating":"6.2","genres":["Action","Comedy","Crime"],"cast":["Vince Vaughn","James Marsden","Eiza González"],"writer":["BenDavid Grabinski"],"director":["BenDavid Grabinski"],"country":"United States","description":"Two friends navigate the dangerous world of organized crime,"},{"imdb_id":"tt29028515","type":"movie","name":"Wasteman","releaseInfo":"2026","imdbRating":"7.2","genres":["Crime","Drama","Thriller"],"cast":["David Jonsson","Tom Blyth","Alex Hassell"],"writer":["Hunter Andrews","Eoin Doran"],"director":["Cal McMau"],"country":"United Kingdom","description":"Follows parolee Taylor whose fresh start hopes are jeopardiz"},{"imdb_id":"tt29283995","type":"movie","name":"Hen","releaseInfo":"2025","genres":["Drama"],"cast":["Yannis Kokiasmenos","Maria Diakopanayotou","Argyris Pandazaras"],"writer":["György Pálfi","Zsófia Ruttkay"],"director":["György Pálfi"],"country":"Germany, Greece, Hungary","description":"As we follow the adventurous story of a hen desperate to rai"},{"imdb_id":"tt32430579","type":"movie","name":"Crime 101","releaseInfo":"2026","imdbRating":"6.8","genres":["Crime","Drama","Thriller"],"cast":["Chris Hemsworth","Mark Ruffalo","Barry Keoghan"],"writer":["Bart Layton","Don Winslow"],"director":["Bart Layton"],"country":"United States, United Kingdom","description":"A meticulous jewel thief risks his flawless record against a"},{"imdb_id":"tt33046197","type":"movie","name":"The Wrecking Crew","releaseInfo":"2026","imdbRating":"6.4","genres":["Action","Comedy","Crime"],"cast":["Dave Bautista","Jason Momoa","Temuera Morrison"],"writer":["Jonathan Tropper"],"director":["Ángel Manuel Soto"],"country":"New Zealand, United States, United Kingdom","description":"Estranged half brothers Jonny, a volatile suspended cop, and"},{"imdb_id":"tt32642706","type":"movie","name":"The Rip","releaseInfo":"2026","imdbRating":"6.7","genres":["Action","Crime","Drama"],"cast":["Matt Damon","Ben Affleck","Steven Yeun"],"writer":["Joe Carnahan","Michael McGrale"],"director":["Joe Carnahan"],"country":"United States","description":"A group of Miami cops discovers a stash of millions in cash,"},{"imdb_id":"tt15181326","type":"movie","name":"Dead Man's Wire","releaseInfo":"2026","imdbRating":"6.4","genres":["Biography","Crime","Drama"],"cast":["Bill Skarsgård","Dacre Montgomery","Al Pacino"],"writer":["Austin Kolodney"],"director":["Gus Van Sant"],"country":"United States, Germany, Israel","description":"On February 8, 1977, Tony Kiritsis entered the office of Ric"},{"imdb_id":"tt33295741","type":"movie","name":"Redux Redux","releaseInfo":"2026","imdbRating":"6.2","genres":["Action","Adventure","Crime"],"cast":["Michaela McManus","Stella Marcus","Jeremy Holm"],"writer":["Kevin McManus","Matthew McManus"],"director":["Kevin McManus","Matthew McManus"],"country":"United States","description":"Irene Kelly travels through parallel universes, repeatedly k"}]}
/catalog/movie/top/genre=Action.json {"metas":[{"imdb_id":"tt33764258","type":"movie","name":"The Odyssey","releaseInfo":"2026","imdbRating":"8.4","genres":["Action","Adventure","Drama"],"cast":["Matt Damon","Tom Holland","Anne Hathaway"],"writer":["Christopher Nolan","Homer"],"director":["Christopher Nolan"],"country":"United Kingdom, United States, Canada, New Zealand, Iceland","description":"After the Trojan War, Odysseus faces a dangerous voyage back"},{"imdb_id":"tt1392170","type":"movie","name":"The Hunger Games","releaseInfo":"2012","imdbRating":"7.2","genres":["Action","Adventure","Sci-Fi"],"cast":["Jennifer Lawrence","Josh Hutcherson","Liam Hemsworth"],"writer":["Gary Ross","Suzanne Collins","Billy Ray"],"director":["Gary Ross"],"country":"United States","description":"Katniss Everdeen voluntarily takes her younger sister's plac"},{"imdb_id":"tt32213169","type":"movie","name":"Way of the Warrior Kid","releaseInfo":"2026","genres":["Action","Adventure","Comedy"],"cast":["Chris Pratt","Linda Cardellini","Jude Hill"],"writer":["Will Staples","Jocko Willink"],"director":["McG"],"country":"United States","description":"A self-doubting kid who gets bullied learns to find his inne"},{"imdb_id":"tt22084616","type":"movie","name":"Spider-Man: Brand New Day","releaseInfo":"2026","imdbRating":"8.0","genres":["Action","Adventure"],"cast":["Tom Holland","Zendaya","Mark Ruffalo"],"writer":["Chris McKenna","Erik Sommers","Stan Lee"],"director":["Destin Daniel Cretton"],"country":"United States, Canada, United Kingdom, Germany","description":"A forgotten Peter Parker lives alone as a full-time Spider-M"},{"imdb_id":"tt10545296","type":"movie","name":"The Hunger Games: The Ballad of Songbirds & Snakes","releaseInfo":"2023","imdbRating":"6.6","genres":["Action","Adventure","Sci-Fi"],"cast":["Rachel Zegler","Tom Blyth","Viola Davis"],"writer":["Michael Lesslie","Michael Arndt","Suzanne Collins"],"director":["Francis Lawrence"],"country":"United States, Canada","description":"Coriolanus Snow mentors and develops feelings for the female"},{"imdb_id":"tt7526136","type":"movie","name":"Heart of the Beast","releaseInfo":"2026","imdbRating":"7.1","genres":["Action","Adventure","Drama"],"cast":["Brad Pitt","J.K. Simmons","Anna Lambe"],"writer":["Cameron Alexander"],"director":["David Ayer"],"country":"United States, New Zealand, Canada","description":"After a harrowing plane crash, Special Forces veteran James "},{"imdb_id":"tt27165187","type":"movie","name":"The End of Oak Street","releaseInfo":"2026","imdbRating":"6.5","genres":["Action","Adventure","Mystery"],"cast":["Anne Hathaway","Ewan McGregor","Maisy Stella"],"writer":["David Robert Mitchell"],"director":["David Robert Mitchell"],"country":"United States, Canada, Australia","description":"The Platt family bands together to navigate their new surrou"},{"imdb_id":"tt1951264","type":"movie","name":"The Hunger Games: Catching Fire","releaseInfo":"2013","imdbRating":"7.5","genres":["Action","Adventure","Romance"],"cast":["Jennifer Lawrence","Josh Hutcherson","Liam Hemsworth"],"writer":["Simon Beaufoy","Michael Arndt","Suzanne Collins"],"director":["Francis Lawrence"],"country":"United States","description":"Katniss Everdeen and Peeta Mellark become targets of the Cap"},{"imdb_id":"tt1951265","type":"movie","name":"The Hunger Games: Mockingjay - Part 1","releaseInfo":"2014","imdbRating":"6.6","genres":["Action","Adventure","Sci-Fi"],"cast":["Jennifer Lawrence","Josh Hutcherson","Liam Hemsworth"],"writer":["Peter Craig","Danny Strong","Suzanne Collins"],"director":["Francis Lawrence"],"country":"United States, Canada, France, United Kingdom","description":"Katniss Everdeen is in District 13 after she shatters the ga"},{"imdb_id":"tt1856101","type":"movie","name":"Blade Runner 2049","releaseInfo":"2017","imdbRating":"8.0","genres":["Action","Drama","Mystery"],"cast":["Harrison Ford","Ryan Gosling","Ana de Armas"],"writer":["Hampton Fancher","Michael Green","Philip K. Dick"],"director":["Denis Villeneuve"],"country":"United States, Canada, Spain","description":"Young Blade Runner K's discovery of a long-buried secret lea"},{"imdb_id":"tt1160419","type":"movie","name":"Dune","releaseInfo":"2021","imdbRating":"8.0","genres":["Action","Adventure","Drama"],"cast":["Timothée Chalamet","Rebecca Ferguson","Zendaya"],"writer":["Jon Spaihts","Denis Villeneuve","Eric Roth"],"director":["Denis Villeneuve"],"country":"Canada, United States","description":"Paul Atreides arrives on Arrakis after his father accepts th"},{"imdb_id":"tt31349844","type":"movie","name":"Runner","releaseInfo":"2026","imdbRating":"6.6","genres":["Action","Comedy","Thriller"],"cast":["Alan Ritchson","Owen Wilson","Rodrigo Santoro"],"writer":["Miles Hubley","Tommy White"],"director":["Scott Waugh"],"country":"Australia, United States, United Kingdom","description":"A former soldier and his unlikely partner become the targets"},{"imdb_id":"tt15047880","type":"movie","name":"Disclosure Day","releaseInfo":"2026","imdbRating":"6.4","genres":["Action","Mystery","Sci-Fi"],"cast":["Emily Blunt","Josh O&apos;Connor","Colin Firth"],"writer":["David Koepp","Steven Spielberg"],"director":["Steven Spielberg"],"country":"United States, Canada, New Zealand, Japan","description":"If you found out we weren't alone, if someone showed you, pr"},{"imdb_id":"tt12003946","type":"movie","name":"Violent Night","releaseInfo":"2022","imdbRating":"6.7","genres":["Action","Comedy","Thriller"],"cast":["David Harbour","John Leguizamo","Beverly D&apos;Angelo"],"writer":["Pat Casey","Josh Miller"],"director":["Tommy Wirkola"],"country":"United States, Canada","description":"When an elite team of mercenaries breaks into a family compo"},{"imdb_id":"tt1951266","type":"movie","name":"The Hunger Games: Mockingjay - Part 2","releaseInfo":"2015","imdbRating":"6.6","genres":["Action","Adventure","Sci-Fi"],"cast":["Jennifer Lawrence","Josh Hutcherson","Liam Hemsworth"],"writer":["Peter Craig","Danny Strong","Suzanne Collins"],"director":["Francis Lawrence"],"country":"United States, Germany, Canada, France, United Kingdom","description":"Katniss and a team of rebels from District 13 prepare for th"},{"imdb_id":"tt0120737","type":"movie","name":"The Lord of the Rings: The Fellowship of the Ring","releaseInfo":"2001","imdbRating":"8.9","genres":["Adventure","Drama","Fantasy"],"cast":["Elijah Wood","Ian McKellen","Orlando Bloom"],"writer":["J.R.R. Tolkien","Fran Walsh","Philippa Boyens"],"director":["Peter Jackson"],"country":"New Zealand, United States","description":"A meek Hobbit from the Shire and eight companions set out on"}]}
/catalog/movie/top/genre=Adventure.json {"metas":[{"imdb_id":"tt33764258","type":"movie","name":"The Odyssey","releaseInfo":"2026","imdbRating":"8.4","genres":["Action","Adventure","Drama"],"cast":["Matt Damon","Tom Holland","Anne Hathaway"],"writer":["Christopher Nolan","Homer"],"director":["Christopher Nolan"],"country":"United Kingdom, United States, Canada, New Zealand, Iceland","description":"After the Trojan War, Odysseus faces a dangerous voyage back"},{"imdb_id":"tt14413964","type":"movie","name":"Steps","releaseInfo":"2026","genres":["Animation","Adventure","Comedy"],"cast":["Amanda Seyfried","Daniel Radcliffe","Peter Dinklage"],"writer":["Jen Chuck","Felicia Ho","Riki Lindhome"],"director":["John Ripa","Alyce Tzue","Priscilla Wong"],"country":"United States, Australia, Canada","description":"Blamed for magical mischief at the Royal Ball, stepsister Li"},{"imdb_id":"tt1392170","type":"movie","name":"The Hunger Games","releaseInfo":"2012","imdbRating":"7.2","genres":["Action","Adventure","Sci-Fi"],"cast":["Jennifer Lawrence","Josh Hutcherson","Liam Hemsworth"],"writer":["Gary Ross","Suzanne Collins","Billy Ray"],"director":["Gary Ross"],"country":"United States","description":"Katniss Everdeen voluntarily takes her younger sister's plac"},{"imdb_id":"tt32213169","type":"movie","name":"Way of the Warrior Kid","releaseInfo":"2026","genres":["Action","Adventure","Comedy"],"cast":["Chris Pratt","Linda Cardellini","Jude Hill"],"writer":["Will Staples","Jocko Willink"],"director":["McG"],"country":"United States","description":"A self-doubting kid who gets bullied learns to find his inne"},{"imdb_id":"tt22084616","type":"movie","name":"Spider-Man: Brand New Day","releaseInfo":"2026","imdbRating":"8.0","genres":["Action","Adventure"],"cast":["Tom Holland","Zendaya","Mark Ruffalo"],"writer":["Chris McKenna","Erik Sommers","Stan Lee"],"director":["Destin Daniel Cretton"],"country":"United States, Canada, United Kingdom, Germany","description":"A forgotten Peter Parker lives alone as a full-time Spider-M"},{"imdb_id":"tt10545296","type":"movie","name":"The Hunger Games: The Ballad of Songbirds & Snakes","releaseInfo":"2023","imdbRating":"6.6","genres":["Action","Adventure","Sci-Fi"],"cast":["Rachel Zegler","Tom Blyth","Viola Davis"],"writer":["Michael Lesslie","Michael Arndt","Suzanne Collins"],"director":["Francis Lawrence"],"country":"United States, Canada","description":"Coriolanus Snow mentors and develops feelings for the female"},{"imdb_id":"tt7526136","type":"movie","name":"Heart of the Beast","releaseInfo":"2026","imdbRating":"7.1","genres":["Action","Adventure","Drama"],"cast":["Brad Pitt","J.K. Simmons","Anna Lambe"],"writer":["Cameron Alexander"],"director":["David Ayer"],"country":"United States, New Zealand, Canada","description":"After a harrowing plane crash, Special Forces veteran James "},{"imdb_id":"tt27165187","type":"movie","name":"The End of Oak Street","releaseInfo":"2026","imdbRating":"6.5","genres":["Action","Adventure","Mystery"],"cast":["Anne Hathaway","Ewan McGregor","Maisy Stella"],"writer":["David Robert Mitchell"],"director":["David Robert Mitchell"],"country":"United States, Canada, Australia","description":"The Platt family bands together to navigate their new surrou"},{"imdb_id":"tt35538033","type":"movie","name":"Resident Evil","releaseInfo":"2026","genres":["Action","Horror","Sci-Fi"],"cast":["Austin Abrams","Paul Walter Hauser","Zach Cherry"],"writer":["Zach Cregger","Shay Hatten"],"director":["Zach Cregger"],"country":"Germany, United States","description":"Follows a hapless courier tasked with delivering a package t"},{"imdb_id":"tt1951264","type":"movie","name":"The Hunger Games: Catching Fire","releaseInfo":"2013","imdbRating":"7.5","genres":["Action","Adventure","Romance"],"cast":["Jennifer Lawrence","Josh Hutcherson","Liam Hemsworth"],"writer":["Simon Beaufoy","Michael Arndt","Suzanne Collins"],"director":["Francis Lawrence"],"country":"United States","description":"Katniss Everdeen and Peeta Mellark become targets of the Cap"},{"imdb_id":"tt12042730","type":"movie","name":"Project Hail Mary","releaseInfo":"2026","imdbRating":"8.2","genres":["Adventure","Comedy","Sci-Fi"],"cast":["Ryan Gosling","Sandra Hüller","James Ortiz"],"writer":["Drew Goddard","Andy Weir"],"director":["Phil Lord","Christopher Miller"],"country":"United States","description":"A science teacher wakes up alone on a spaceship. As his memo"},{"imdb_id":"tt0319343","type":"movie","name":"Elf","releaseInfo":"2003","imdbRating":"7.1","genres":["Adventure","Comedy","Family"],"cast":["Will Ferrell","James Caan","Bob Newhart"],"writer":["David Berenbaum"],"director":["Jon Favreau"],"country":"United States","description":"A man raised by Santa's elves travels from the North Pole to"},{"imdb_id":"tt1951265","type":"movie","name":"The Hunger Games: Mockingjay - Part 1","releaseInfo":"2014","imdbRating":"6.6","genres":["Action","Adventure","Sci-Fi"],"cast":["Jennifer Lawrence","Josh Hutcherson","Liam Hemsworth"],"writer":["Peter Craig","Danny Strong","Suzanne Collins"],"director":["Francis Lawrence"],"country":"United States, Canada, France, United Kingdom","description":"Katniss Everdeen is in District 13 after she shatters the ga"},{"imdb_id":"tt1160419","type":"movie","name":"Dune","releaseInfo":"2021","imdbRating":"8.0","genres":["Action","Adventure","Drama"],"cast":["Timothée Chalamet","Rebecca Ferguson","Zendaya"],"writer":["Jon Spaihts","Denis Villeneuve","Eric Roth"],"director":["Denis Villeneuve"],"country":"Canada, United States","description":"Paul Atreides arrives on Arrakis after his father accepts th"},{"imdb_id":"tt1951266","type":"movie","name":"The Hunger Games: Mockingjay - Part 2","releaseInfo":"2015","imdbRating":"6.6","genres":["Action","Adventure","Sci-Fi"],"cast":["Jennifer Lawrence","Josh Hutcherson","Liam Hemsworth"],"writer":["Peter Craig","Danny Strong","Suzanne Collins"],"director":["Francis Lawrence"],"country":"United States, Germany, Canada, France, United Kingdom","description":"Katniss and a team of rebels from District 13 prepare for th"},{"imdb_id":"tt0120737","type":"movie","name":"The Lord of the Rings: The Fellowship of the Ring","releaseInfo":"2001","imdbRating":"8.9","genres":["Adventure","Drama","Fantasy"],"cast":["Elijah Wood","Ian McKellen","Orlando Bloom"],"writer":["J.R.R. Tolkien","Fran Walsh","Philippa Boyens"],"director":["Peter Jackson"],"country":"New Zealand, United States","description":"A meek Hobbit from the Shire and eight companions set out on"}]}
/catalog/movie/top/genre=Crime.json {"metas":[{"imdb_id":"tt34206385","type":"movie","name":"Primetime","releaseInfo":"2026","imdbRating":"7.0","genres":["Biography","Crime","Drama"],"cast":["Robert Pattinson","Merritt Wever","Skyler Gisondo"],"writer":["Ajon Singh","Luke Dittrich"],"director":["Lance Oppenheim"],"country":"United States","description":"In 2006, To Catch a Predator host Chris Hansen sets out to m"},{"imdb_id":"tt32261958","type":"movie","name":"Verity","releaseInfo":"2026","genres":["Crime","Drama","Mystery"],"cast":["Anne Hathaway","Dakota Johnson","Josh Hartnett"],"writer":["Nick Antosca","Colleen Hoover","Will Honley"],"director":["Michael Showalter"],"country":"United States","description":"Lowen Ashleigh gets hired by Jeremy Crawford to ghostwrite n"},{"imdb_id":"tt0111161","type":"movie","name":"The Shawshank Redemption","releaseInfo":"1994","imdbRating":"9.3","genres":["Drama"],"cast":["Tim Robbins","Morgan Freeman","Bob Gunton"],"writer":["Stephen King","Frank Darabont"],"director":["Frank Darabont"],"country":"United States","description":"After a banker is sentenced to life in Shawshank Prison, he "},{"imdb_id":"tt20969586","type":"movie","name":"Thunderbolts*","releaseInfo":"2025","imdbRating":"7.1","genres":["Action","Adventure","Crime"],"cast":["Florence Pugh","Sebastian Stan","Julia Louis-Dreyfus"],"writer":["Eric Pearson","Joanna Calo","Kurt Busiek"],"director":["Jake Schreier"],"country":"United States, Australia, Canada","description":"After finding themselves ensnared in a death trap, an unconv"},{"imdb_id":"tt14129116","type":"movie","name":"A Talent for Murder","releaseInfo":"2026","genres":["Biography","Crime","Drama"],"cast":["Olivia Cooke","Helen Mirren","Alden Ehrenreich"],"writer":["Joanna Murray-Smith"],"director":["Anton Corbijn"],"country":"Switzerland, Australia, Italy, United States, United Kingdom","description":"A mysterious young man from a New York publisher is sent to "},{"imdb_id":"tt1375666","type":"movie","name":"Inception","releaseInfo":"2010","imdbRating":"8.8","genres":["Adventure","Sci-Fi","Thriller"],"cast":["Leonardo DiCaprio","Joseph Gordon-Levitt","Elliot Page"],"writer":["Christopher Nolan"],"director":["Christopher Nolan"],"country":"United Kingdom, United States","description":"A thief who steals corporate secrets through the use of drea"},{"imdb_id":"tt1392214","type":"movie","name":"Prisoners","releaseInfo":"2013","imdbRating":"8.2","genres":["Crime","Drama","Mystery"],"cast":["Hugh Jackman","Jake Gyllenhaal","Viola Davis"],"writer":["Aaron Guzikowski"],"director":["Denis Villeneuve"],"country":"United States","description":"A desperate father takes the law into his own hands after po"},{"imdb_id":"tt0068646","type":"movie","name":"The Godfather","releaseInfo":"1972","imdbRating":"9.2","genres":["Crime","Drama"],"cast":["Marlon Brando","Al Pacino","James Caan"],"writer":["Mario Puzo","Francis Ford Coppola"],"director":["Francis Ford Coppola"],"country":"United States","description":"The aging patriarch of an organized crime dynasty transfers "},{"imdb_id":"tt30144839","type":"movie","name":"One Battle After Another","releaseInfo":"2025","imdbRating":"7.6","genres":["Crime","Thriller"],"cast":["Leonardo DiCaprio","Sean Penn","Benicio Del Toro"],"writer":["Paul Thomas Anderson","Thomas Pynchon"],"director":["Paul Thomas Anderson"],"country":"United States","description":"When their enemy resurfaces after 16 years, a group of ex-re"},{"imdb_id":"tt14364480","type":"movie","name":"Wake Up Dead Man","releaseInfo":"2025","imdbRating":"7.3","genres":["Comedy","Crime","Drama"],"cast":["Daniel Craig","Josh O&apos;Connor","Glenn Close"],"writer":["Rian Johnson"],"director":["Rian Johnson"],"country":"United States","description":"Detective Benoit Blanc teams up with an earnest young priest"},{"imdb_id":"tt6933238","type":"movie","name":"Unabomber","releaseInfo":"2026","imdbRating":"6.2","genres":["Biography","Crime","Drama"],"cast":["Russell Crowe","Shailene Woodley","Jacob Tremblay"],"writer":["Sam Chalsen","Nelson Greaves"],"director":["Janus Metz"],"country":"United States","description":"A Harvard student becomes the Unabomber after psychological "},{"imdb_id":"tt11561116","type":"movie","name":"The Whisper Man","releaseInfo":"2026","genres":["Crime","Drama","Thriller"],"cast":["Robert De Niro","Michelle Monaghan","Adam Scott"],"writer":["Ben Jacoby","Alex North","Chase Palmer"],"director":["James Ashcroft"],"country":"United States","description":"A grieving father and his young son relocate to the quiet to"},{"imdb_id":"tt33296751","type":"movie","name":"Tuner","releaseInfo":"2026","imdbRating":"7.2","genres":["Crime","Drama","Music"],"cast":["Leo Woodall","Dustin Hoffman","Alisen Richmond-Peck"],"writer":["Daniel Roher","Robert Ramsey"],"director":["Daniel Roher"],"country":"Canada, United States","description":"A talented piano tuner who suffers from hyperacusis discover"},{"imdb_id":"tt1877830","type":"movie","name":"The Batman","releaseInfo":"2022","imdbRating":"7.8","genres":["Action","Crime","Mystery"],"cast":["Robert Pattinson","Zoë Kravitz","Jeffrey Wright"],"writer":["Matt Reeves","Peter Craig","Bob Kane"],"director":["Matt Reeves"],"country":"United States","description":"When a sadistic serial killer begins murdering key political"},{"imdb_id":"tt0113277","type":"movie","name":"Heat","releaseInfo":"1995","imdbRating":"8.3","genres":["Action","Crime","Drama"],"cast":["Al Pacino","Robert De Niro","Val Kilmer"],"writer":["Michael Mann"],"director":["Michael Mann"],"country":"United States","description":"A group of high-end professional thieves start to feel the h"},{"imdb_id":"tt0114369","type":"movie","name":"Seven","releaseInfo":"1995","imdbRating":"8.6","genres":["Crime","Drama","Mystery"],"cast":["Morgan Freeman","Brad Pitt","Kevin Spacey"],"writer":["Andrew Kevin Walker"],"director":["David Fincher"],"country":"United States","description":"Two detectives try to track down a serial killer who chooses"}]}
/catalog/movie/top/genre=Drama.json {"metas":[{"imdb_id":"tt36413910","type":"movie","name":"The Mosquito Bowl","releaseInfo":"2026","genres":["Drama","History","War"],"cast":["Nicholas Galitzine","Bill Skarsgård","Ray Nicholson"],"writer":["Peter Berg","Buzz Bissinger","Mark L. Smith"],"director":["Peter Berg"],"country":"United States","description":"After Pearl Harbor, four star college footballers join the M"},{"imdb_id":"tt33764258","type":"movie","name":"The Odyssey","releaseInfo":"2026","imdbRating":"8.4","genres":["Action","Adventure","Drama"],"cast":["Matt Damon","Tom Holland","Anne Hathaway"],"writer":["Christopher Nolan","Homer"],"director":["Christopher Nolan"],"country":"United Kingdom, United States, Canada, New Zealand, Iceland","description":"After the Trojan War, Odysseus faces a dangerous voyage back"},{"imdb_id":"tt6611324","type":"movie","name":"The Bodyguard","releaseInfo":"2026","genres":["Comedy","Drama","Romance"],"cast":["Leighton Meester","Jared Padalecki","Andie MacDowell"],"writer":["Erin Cardillo","Katherine Center","Richard Keith"],"director":["Elizabeth Allen Rosenbaum"],"country":"United States","description":"A skilled bodyguard is assigned to protect a reclusive movie"},{"imdb_id":"tt37267166","type":"movie","name":"The Hunchback, Soul of Paris","releaseInfo":"2026","genres":["Drama"],"cast":["Vincent Cassel","Benjamin Voisin","Jean-François Richet"],"writer":["Éric Besnard","Edgar Marie"],"director":["Jean-François Richet"],"country":"France","description":"As cholera threatens to ravage the city of Paris in 1830, a "},{"imdb_id":"tt32213169","type":"movie","name":"Way of the Warrior Kid","releaseInfo":"2026","genres":["Action","Adventure","Comedy"],"cast":["Chris Pratt","Linda Cardellini","Jude Hill"],"writer":["Will Staples","Jocko Willink"],"director":["McG"],"country":"United States","description":"A self-doubting kid who gets bullied learns to find his inne"},{"imdb_id":"tt29611136","type":"movie","name":"Wicker","releaseInfo":"2026","imdbRating":"7.4","genres":["Comedy","Drama","Fantasy"],"cast":["Olivia Colman","Alexander Skarsgård","Elizabeth Debicki"],"writer":["Alex Huston Fischer","Eleanor Wilson","Ursula Wills"],"director":["Alex Huston Fischer","Eleanor Wilson"],"country":"United Kingdom, United States, Australia, Hungary","description":"An ostracized fisherwoman commissions the local basketmaker "},{"imdb_id":"tt7526136","type":"movie","name":"Heart of the Beast","releaseInfo":"2026","imdbRating":"7.1","genres":["Action","Adventure","Drama"],"cast":["Brad Pitt","J.K. Simmons","Anna Lambe"],"writer":["Cameron Alexander"],"director":["David Ayer"],"country":"United States, New Zealand, Canada","description":"After a harrowing plane crash, Special Forces veteran James "},{"imdb_id":"tt37510326","type":"movie","name":"The Social Reckoning","releaseInfo":"2026","genres":["Biography","Drama"],"cast":["Billy Magnussen","Betty Gilpin","Jeremy Allen White"],"writer":["Jeff Horwitz","Aaron Sorkin"],"director":["Aaron Sorkin"],"country":"United States","description":"Follows Frances Haugen, a young Facebook engineer, who enlis"},{"imdb_id":"tt34206385","type":"movie","name":"Primetime","releaseInfo":"2026","imdbRating":"7.0","genres":["Biography","Crime","Drama"],"cast":["Robert Pattinson","Merritt Wever","Skyler Gisondo"],"writer":["Ajon Singh","Luke Dittrich"],"director":["Lance Oppenheim"],"country":"United States","description":"In 2006, To Catch a Predator host Chris Hansen sets out to m"},{"imdb_id":"tt38515310","type":"movie","name":"A Dog's Perfect Christmas","releaseInfo":"2026","genres":["Drama"],"cast":["Mary Steenburgen","Jennifer Tilly","Dennis Quaid"],"writer":["W. Bruce Cameron","Cathryn Michon"],"director":["Cathryn Michon"],"country":"Canada","description":"A sage basset hound narrates how his family faces turmoil wh"},{"imdb_id":"tt0314331","type":"movie","name":"Love Actually","releaseInfo":"2003","imdbRating":"7.5","genres":["Comedy","Drama","Romance"],"cast":["Hugh Grant","Martine McCutcheon","Liam Neeson"],"writer":["Richard Curtis"],"director":["Richard Curtis"],"country":"United Kingdom, France, United States","description":"Follows the lives of eight very different couples in dealing"},{"imdb_id":"tt33095251","type":"movie","name":"Tony","releaseInfo":"2026","imdbRating":"7.6","genres":["Biography","Comedy","Drama"],"cast":["Dominic Sessa","Antonio Banderas","Emilia Jones"],"writer":["Todd Bartels","Lou Howe","Matt Johnson"],"director":["Matt Johnson"],"country":"United States, Canada","description":"A 19-year-old Anthony Bourdain travels to Provincetown and s"},{"imdb_id":"tt14173636","type":"movie","name":"The Invite","releaseInfo":"2026","imdbRating":"7.5","genres":["Comedy","Drama","Romance"],"cast":["Seth Rogen","Olivia Wilde","Penélope Cruz"],"writer":["Cesc Gay","Will McCormack","Rashida Jones"],"director":["Olivia Wilde"],"country":"United States","description":"Joe and Angela's marriage is on thin ice. When they invite t"},{"imdb_id":"tt0093748","type":"movie","name":"Planes, Trains & Automobiles","releaseInfo":"1987","imdbRating":"7.6","genres":["Comedy","Drama"],"cast":["Steve Martin","John Candy","Laila Robins"],"writer":["John Hughes"],"director":["John Hughes"],"country":"United States","description":"A Chicago advertising man must struggle to travel home from "},{"imdb_id":"tt32261958","type":"movie","name":"Verity","releaseInfo":"2026","genres":["Crime","Drama","Mystery"],"cast":["Anne Hathaway","Dakota Johnson","Josh Hartnett"],"writer":["Nick Antosca","Colleen Hoover","Will Honley"],"director":["Michael Showalter"],"country":"United States","description":"Lowen Ashleigh gets hired by Jeremy Crawford to ghostwrite n"},{"imdb_id":"tt1856101","type":"movie","name":"Blade Runner 2049","releaseInfo":"2017","imdbRating":"8.0","genres":["Action","Drama","Mystery"],"cast":["Harrison Ford","Ryan Gosling","Ana de Armas"],"writer":["Hampton Fancher","Michael Green","Philip K. Dick"],"director":["Denis Villeneuve"],"country":"United States, Canada, Spain","description":"Young Blade Runner K's discovery of a long-buried secret lea"}]}
/catalog/movie/top/search=Brad%20Pitt.json {"metas":[{"imdb_id":"tt22592434","type":"movie","name":"Brad Pitt: More Than a Pretty Face","releaseInfo":"2022"},{"imdb_id":"tt15012312","type":"movie","name":"Brad Pitt: Breaking Hollywood","releaseInfo":"2021"},{"imdb_id":"tt40571699","type":"movie","name":"Brad Pitt: A Documentary","releaseInfo":"2023"},{"imdb_id":"tt12179456","type":"movie","name":"Brad Pitt & Jennifer Aniston: Hollywood's Couple of the Year","releaseInfo":"2000"},{"imdb_id":"tt17544934","type":"movie","name":"Brad Pitt: Hollywood Hunk","releaseInfo":"2000"},{"imdb_id":"tt52803332","type":"movie","name":"Fincher, Tarantino & Brad Pitt on Making 'Cliff Booth' & Their Hollywood Careers","releaseInfo":"2026"},{"imdb_id":"tt1346700","type":"movie","name":"Primetime Live: Brad Pitt's Journey to Africa","releaseInfo":"2005"},{"imdb_id":"tt6543006","type":"movie","name":"Lonely Man - Brad Pitt","releaseInfo":"2014"},{"imdb_id":"tt31362901","type":"movie","name":"Die Brad Pitt Story","releaseInfo":"2020"},{"imdb_id":"tt19892260","type":"movie","name":"Celebrity News Reels Presents: Hollywood's Hottest Hunk: Brad Pitt","releaseInfo":"2006"},{"imdb_id":"tt0301369","type":"movie","name":"Growing Up Grizzly","releaseInfo":"2001"},{"imdb_id":"tt7526136","type":"movie","name":"Heart of the Beast","releaseInfo":"2026"}]}
/catalog/movie/top/search=Cary%20Joji%20Fukunaga.json {"metas":[{"imdb_id":"tt2382320","type":"movie","name":"No Time to Die","releaseInfo":"2021"},{"imdb_id":"tt1396484","type":"movie","name":"It","releaseInfo":"2017"},{"imdb_id":"tt1365050","type":"movie","name":"Beasts of No Nation","releaseInfo":"2015"},{"imdb_id":"tt1229822","type":"movie","name":"Jane Eyre","releaseInfo":"2011"},{"imdb_id":"tt1127715","type":"movie","name":"Sin Nombre","releaseInfo":"2009"},{"imdb_id":"tt3279350","type":"movie","name":"Blood on Snow","releaseInfo":"2027"},{"imdb_id":"tt1512746","type":"movie","name":"Chinatown Film Project","releaseInfo":"2009"},{"imdb_id":"tt15737340","type":"movie","name":"007: The Daniel Craig Years","releaseInfo":"2021"},{"imdb_id":"tt14403026","type":"movie","name":"Tokyo Ghost"},{"imdb_id":"tt3139884","type":"movie","name":"Noble Assassin"},{"imdb_id":"tt3606494","type":"movie","name":"Untitled Cary Fukunaga Project"},{"imdb_id":"tt3698602","type":"movie","name":"The Black Count"}]}
/catalog/movie/top/search=Casino%20Royale.json {"metas":[{"imdb_id":"tt0381061","type":"movie","name":"Casino Royale","releaseInfo":"2006"},{"imdb_id":"tt0061452","type":"movie","name":"Casino Royale","releaseInfo":"1967"},{"imdb_id":"tt0926129","type":"movie","name":"Prom Night","releaseInfo":"2008"},{"imdb_id":"tt0949836","type":"movie","name":"The Real Casino Royale","releaseInfo":"2006"},{"imdb_id":"tt1385626","type":"movie","name":"The Real Casino Royale","releaseInfo":"2009"},{"imdb_id":"tt10927140","type":"movie","name":"Casino Royale Special","releaseInfo":"2006"},{"imdb_id":"tt33397626","type":"movie","name":"RiffTrax: Casino Royale","releaseInfo":"2007"},{"imdb_id":"tt10926768","type":"movie","name":"Casino Royale: Royal World Premiere","releaseInfo":"2006"},{"imdb_id":"tt27575980","type":"movie","name":"The Royale Flesh Casino"},{"imdb_id":"tt0907299","type":"movie","name":"Becoming Bond","releaseInfo":"2006"}]}
/catalog/movie/top/search=Chuck%20Palahniuk.json {"metas":[{"imdb_id":"tt0398273","type":"movie","name":"Postcards from the Future: The Chuck Palahniuk Documentary","releaseInfo":"2003"},{"imdb_id":"tt0137523","type":"movie","name":"Fight Club","releaseInfo":"1999"},{"imdb_id":"tt1024715","type":"movie","name":"Choke","releaseInfo":"2008"},{"imdb_id":"tt3479858","type":"movie","name":"The Royal Bengal Tiger","releaseInfo":"2014"},{"imdb_id":"tt3890144","type":"movie","name":"Temple of Art","releaseInfo":"2018"},{"imdb_id":"tt1151478","type":"movie","name":"Survivor"},{"imdb_id":"tt1284584","type":"movie","name":"Rant"},{"imdb_id":"tt1773686","type":"movie","name":"Snuff"},{"imdb_id":"tt1991073","type":"movie","name":"Invisible Monsters"},{"imdb_id":"tt35505543","type":"movie","name":"Survivor"},{"imdb_id":"tt4546372","type":"movie","name":"Lullaby"}]}
/catalog/movie/top/search=Daniel%20Craig.json {"metas":[{"imdb_id":"tt15737340","type":"movie","name":"007: The Daniel Craig Years","releaseInfo":"2021"},{"imdb_id":"tt14364480","type":"movie","name":"Wake Up Dead Man","releaseInfo":"2025"},{"imdb_id":"tt2382320","type":"movie","name":"No Time to Die","releaseInfo":"2021"},{"imdb_id":"tt11564570","type":"movie","name":"Glass Onion","releaseInfo":"2022"},{"imdb_id":"tt8946378","type":"movie","name":"Knives Out","releaseInfo":"2019"},{"imdb_id":"tt0381061","type":"movie","name":"Casino Royale","releaseInfo":"2006"},{"imdb_id":"tt1074638","type":"movie","name":"Skyfall","releaseInfo":"2012"},{"imdb_id":"tt0830515","type":"movie","name":"Quantum of Solace","releaseInfo":"2008"},{"imdb_id":"tt1568346","type":"movie","name":"The Girl with the Dragon Tattoo","releaseInfo":"2011"},{"imdb_id":"tt2379713","type":"movie","name":"Spectre","releaseInfo":"2015"},{"imdb_id":"tt0375912","type":"movie","name":"Layer Cake","releaseInfo":"2004"},{"imdb_id":"tt0409847","type":"movie","name":"Cowboys & Aliens","releaseInfo":"2011"}]}
/catalog/movie/top/search=David%20Fincher.json {"metas":[{"imdb_id":"tt1202580","type":"movie","name":"Heavy Metal"},{"imdb_id":"tt0137523","type":"movie","name":"Fight Club","releaseInfo":"1999"},{"imdb_id":"tt0114369","type":"movie","name":"Seven","releaseInfo":"1995"},{"imdb_id":"tt2267998","type":"movie","name":"Gone Girl","releaseInfo":"2014"},{"imdb_id":"tt1285016","type":"movie","name":"The Social Network","releaseInfo":"2010"},{"imdb_id":"tt36408401","type":"movie","name":"The Further Mis-Adventures of Cliff Booth","releaseInfo":"2026"},{"imdb_id":"tt0443706","type":"movie","name":"Zodiac","releaseInfo":"2007"},{"imdb_id":"tt0421715","type":"movie","name":"The Curious Case of Benjamin Button","releaseInfo":"2008"},{"imdb_id":"tt1136617","type":"movie","name":"The Killer","releaseInfo":"2023"},{"imdb_id":"tt1568346","type":"movie","name":"The Girl with the Dragon Tattoo","releaseInfo":"2011"},{"imdb_id":"tt0119174","type":"movie","name":"The Game","releaseInfo":"1997"},{"imdb_id":"tt0103644","type":"movie","name":"Alien³","releaseInfo":"1992"}]}
/catalog/movie/top/search=Fight%20Club.json {"metas":[{"imdb_id":"tt0137523","type":"movie","name":"Fight Club","releaseInfo":"1999"},{"imdb_id":"tt15561202","type":"movie","name":"Fight Club","releaseInfo":"2023"},{"imdb_id":"tt0456413","type":"movie","name":"Fight Club: Members Only","releaseInfo":"2006"},{"imdb_id":"tt5153860","type":"movie","name":"Female Fight Squad","releaseInfo":"2016"},{"imdb_id":"tt3560742","type":"movie","name":"Zombie Fight Club","releaseInfo":"2014"},{"imdb_id":"tt3072180","type":"movie","name":"Florence Fight Club","releaseInfo":"2015"},{"imdb_id":"tt1614969","type":"movie","name":"Florence Fight Club","releaseInfo":"2010"},{"imdb_id":"tt41988273","type":"movie","name":"Pension Fight Club","releaseInfo":"2026"},{"imdb_id":"tt29397285","type":"movie","name":"Great White Fight Club","releaseInfo":"2023"},{"imdb_id":"tt15301736","type":"movie","name":"Triller Fight Club: Paul vs. Askren","releaseInfo":"2021"},{"imdb_id":"tt0786999","type":"movie","name":"Fight club camp kusse: Stand up på Skanderborg","releaseInfo":"2006"},{"imdb_id":"tt3519952","type":"movie","name":"Brooklyn Girls Fight Club","releaseInfo":"2013"}]}
/catalog/movie/top/search=Jim%20Uhls.json {"metas":[{"imdb_id":"tt0137523","type":"movie","name":"Fight Club","releaseInfo":"1999"},{"imdb_id":"tt0489099","type":"movie","name":"Jumper","releaseInfo":"2008"},{"imdb_id":"tt0233105","type":"movie","name":"Semper Fi","releaseInfo":"2001"},{"imdb_id":"tt0418209","type":"movie","name":"Sweet Talk","releaseInfo":"2004"},{"imdb_id":"tt0366452","type":"movie","name":"Flicker"},{"imdb_id":"tt0871441","type":"movie","name":"Rex Mundi"},{"imdb_id":"tt2082453","type":"movie","name":"The Destroyer"},{"imdb_id":"tt31974313","type":"movie","name":"A Tortured Mind: The Reality of Post-Incarceration Syndrome"},{"imdb_id":"tt4546514","type":"movie","name":"The Leviathan"}]}
/catalog/movie/top/search=John%20Logan.json {"metas":[{"imdb_id":"tt14502344","type":"movie","name":"They/Them","releaseInfo":"2022"},{"imdb_id":"tt11378946","type":"movie","name":"Michael","releaseInfo":"2026"},{"imdb_id":"tt0172495","type":"movie","name":"Gladiator","releaseInfo":"2000"},{"imdb_id":"tt1074638","type":"movie","name":"Skyfall","releaseInfo":"2012"},{"imdb_id":"tt0325710","type":"movie","name":"The Last Samurai","releaseInfo":"2003"},{"imdb_id":"tt2379713","type":"movie","name":"Spectre","releaseInfo":"2015"},{"imdb_id":"tt0338751","type":"movie","name":"The Aviator","releaseInfo":"2004"},{"imdb_id":"tt0408236","type":"movie","name":"Sweeney Todd: The Demon Barber of Fleet Street","releaseInfo":"2007"},{"imdb_id":"tt0970179","type":"movie","name":"Hugo","releaseInfo":"2011"},{"imdb_id":"tt1192628","type":"movie","name":"Rango","releaseInfo":"2011"},{"imdb_id":"tt0146838","type":"movie","name":"Any Given Sunday","releaseInfo":"1999"},{"imdb_id":"tt0268695","type":"movie","name":"The Time Machine","releaseInfo":"2002"}]}
/catalog/movie/top/search=Johnny%20English.json {"metas":[{"imdb_id":"tt0274166","type":"movie","name":"Johnny English","releaseInfo":"2003"},{"imdb_id":"tt1634122","type":"movie","name":"Johnny English Reborn","releaseInfo":"2011"},{"imdb_id":"tt6921996","type":"movie","name":"Johnny English Strikes Again","releaseInfo":"2018"},{"imdb_id":"tt2079519","type":"movie","name":"Johnny English Reborn T4 Movie Special","releaseInfo":"2011"},{"imdb_id":"tt31240068","type":"movie","name":"Johnny English 4"}]}
/catalog/movie/top/search=Martin%20Campbell.json {"metas":[{"imdb_id":"tt0381061","type":"movie","name":"Casino Royale","releaseInfo":"2006"},{"imdb_id":"tt0113189","type":"movie","name":"GoldenEye","releaseInfo":"1995"},{"imdb_id":"tt1133985","type":"movie","name":"Green Lantern","releaseInfo":"2011"},{"imdb_id":"tt0120746","type":"movie","name":"The Mask of Zorro","releaseInfo":"1998"},{"imdb_id":"tt27812086","type":"movie","name":"Cleaner","releaseInfo":"2025"},{"imdb_id":"tt1615160","type":"movie","name":"The Foreigner","releaseInfo":"2017"},{"imdb_id":"tt0386140","type":"movie","name":"The Legend of Zorro","releaseInfo":"2005"},{"imdb_id":"tt36948232","type":"movie","name":"Just Play Dead","releaseInfo":"2026"},{"imdb_id":"tt6079772","type":"movie","name":"The Protégé","releaseInfo":"2021"},{"imdb_id":"tt1226273","type":"movie","name":"Edge of Darkness","releaseInfo":"2010"},{"imdb_id":"tt11827628","type":"movie","name":"Memory","releaseInfo":"2022"},{"imdb_id":"tt0190865","type":"movie","name":"Vertical Limit","releaseInfo":"2000"}]}
/catalog/movie/top/search=Neal%20Purvis.json {"metas":[{"imdb_id":"tt1711378","type":"movie","name":"Untitled Neal Purvis/Robert Wade Project"},{"imdb_id":"tt2382320","type":"movie","name":"No Time to Die","releaseInfo":"2021"},{"imdb_id":"tt0381061","type":"movie","name":"Casino Royale","releaseInfo":"2006"},{"imdb_id":"tt1074638","type":"movie","name":"Skyfall","releaseInfo":"2012"},{"imdb_id":"tt0830515","type":"movie","name":"Quantum of Solace","releaseInfo":"2008"},{"imdb_id":"tt2379713","type":"movie","name":"Spectre","releaseInfo":"2015"},{"imdb_id":"tt0246460","type":"movie","name":"Die Another Day","releaseInfo":"2002"},{"imdb_id":"tt0143145","type":"movie","name":"The World Is Not Enough","releaseInfo":"1999"},{"imdb_id":"tt1634122","type":"movie","name":"Johnny English Reborn","releaseInfo":"2011"},{"imdb_id":"tt0274166","type":"movie","name":"Johnny English","releaseInfo":"2003"},{"imdb_id":"tt0134033","type":"movie","name":"Plunkett & Macleane","releaseInfo":"1999"},{"imdb_id":"tt0102288","type":"movie","name":"Let Him Have It","releaseInfo":"1991"}]}
/catalog/movie/top/search=No%20Time%20to%20Die.json {"metas":[{"imdb_id":"tt2382320","type":"movie","name":"No Time to Die","releaseInfo":"2021"},{"imdb_id":"tt0103987","type":"movie","name":"Columbo: No Time to Die","releaseInfo":"1992"},{"imdb_id":"tt0899070","type":"movie","name":"No Time to Die","releaseInfo":"2006"},{"imdb_id":"tt9519334","type":"movie","name":"No Time to Die","releaseInfo":"2013"},{"imdb_id":"tt15790528","type":"movie","name":"Bond 25: CNN 'No Time to Die' Special","releaseInfo":"2021"},{"imdb_id":"tt0052271","type":"movie","name":"Tank Force","releaseInfo":"1958"},{"imdb_id":"tt0087118","type":"movie","name":"Hijacked to Hell","releaseInfo":"1984"},{"imdb_id":"tt21797146","type":"movie","name":"No Compromise When It's Time to Die","releaseInfo":"2022"}]}
/catalog/movie/top/search=Paul%20Haggis.json {"metas":[{"imdb_id":"tt0375679","type":"movie","name":"Crash","releaseInfo":"2004"},{"imdb_id":"tt0381061","type":"movie","name":"Casino Royale","releaseInfo":"2006"},{"imdb_id":"tt0830515","type":"movie","name":"Quantum of Solace","releaseInfo":"2008"},{"imdb_id":"tt0405159","type":"movie","name":"Million Dollar Baby","releaseInfo":"2004"},{"imdb_id":"tt1458175","type":"movie","name":"The Next Three Days","releaseInfo":"2010"},{"imdb_id":"tt0478134","type":"movie","name":"In the Valley of Elah","releaseInfo":"2007"},{"imdb_id":"tt0498380","type":"movie","name":"Letters from Iwo Jima","releaseInfo":"2006"},{"imdb_id":"tt0418689","type":"movie","name":"Flags of Our Fathers","releaseInfo":"2006"},{"imdb_id":"tt2343793","type":"movie","name":"Third Person","releaseInfo":"2013"},{"imdb_id":"tt4257858","type":"movie","name":"Going Clear: Scientology & the Prison of Belief","releaseInfo":"2015"},{"imdb_id":"tt0434139","type":"movie","name":"The Last Kiss","releaseInfo":"2006"},{"imdb_id":"tt0114244","type":"movie","name":"Red Hot","releaseInfo":"1993"}]}
/catalog/movie/top/search=Robert%20Wade.json {"metas":[{"imdb_id":"tt1711378","type":"movie","name":"Untitled Neal Purvis/Robert Wade Project"},{"imdb_id":"tt2382320","type":"movie","name":"No Time to Die","releaseInfo":"2021"},{"imdb_id":"tt0381061","type":"movie","name":"Casino Royale","releaseInfo":"2006"},{"imdb_id":"tt1074638","type":"movie","name":"Skyfall","releaseInfo":"2012"},{"imdb_id":"tt0830515","type":"movie","name":"Quantum of Solace","releaseInfo":"2008"},{"imdb_id":"tt2379713","type":"movie","name":"Spectre","releaseInfo":"2015"},{"imdb_id":"tt0246460","type":"movie","name":"Die Another Day","releaseInfo":"2002"},{"imdb_id":"tt0143145","type":"movie","name":"The World Is Not Enough","releaseInfo":"1999"},{"imdb_id":"tt1634122","type":"movie","name":"Johnny English Reborn","releaseInfo":"2011"},{"imdb_id":"tt0274166","type":"movie","name":"Johnny English","releaseInfo":"2003"},{"imdb_id":"tt0134033","type":"movie","name":"Plunkett & Macleane","releaseInfo":"1999"},{"imdb_id":"tt0102288","type":"movie","name":"Let Him Have It","releaseInfo":"1991"}]}
/catalog/movie/top/search=Sam%20Mendes.json {"metas":[{"imdb_id":"tt42721599","type":"movie","name":"Untitled Sam Mendes Beatles Project","releaseInfo":"2028"},{"imdb_id":"tt1176740","type":"movie","name":"Away We Go","releaseInfo":"2009"},{"imdb_id":"tt1074638","type":"movie","name":"Skyfall","releaseInfo":"2012"},{"imdb_id":"tt0169547","type":"movie","name":"American Beauty","releaseInfo":"1999"},{"imdb_id":"tt2379713","type":"movie","name":"Spectre","releaseInfo":"2015"},{"imdb_id":"tt8579674","type":"movie","name":"1917","releaseInfo":"2019"},{"imdb_id":"tt0257044","type":"movie","name":"Road to Perdition","releaseInfo":"2002"},{"imdb_id":"tt0418763","type":"movie","name":"Jarhead","releaseInfo":"2005"},{"imdb_id":"tt0959337","type":"movie","name":"Revolutionary Road","releaseInfo":"2008"},{"imdb_id":"tt14402146","type":"movie","name":"Empire of Light","releaseInfo":"2022"},{"imdb_id":"tt23781890","type":"movie","name":"National Theatre Live: The Motive and the Cue","releaseInfo":"2024"},{"imdb_id":"tt0436153","type":"movie","name":"Cabaret","releaseInfo":"1993"}]}
/catalog/movie/top/search=Skyfall.json {"metas":[{"imdb_id":"tt1074638","type":"movie","name":"Skyfall","releaseInfo":"2012"},{"imdb_id":"tt3136962","type":"movie","name":"Skyfall: Modern Day Bond","releaseInfo":"2013"},{"imdb_id":"tt2467360","type":"movie","name":"The Secrets of 'Skyfall'","releaseInfo":"2012"},{"imdb_id":"tt10994794","type":"movie","name":"Skyfall on Set","releaseInfo":"2012"},{"imdb_id":"tt0166013","type":"movie","name":"When the Sky Falls","releaseInfo":"2000"},{"imdb_id":"tt4477106","type":"movie","name":"When the Sky Falls","releaseInfo":"2015"},{"imdb_id":"tt38287224","type":"movie","name":"Until the Sky Falls Quiet","releaseInfo":"2025"},{"imdb_id":"tt39956957","type":"movie","name":"Big Sky Falling","releaseInfo":"2026"},{"imdb_id":"tt1316078","type":"movie","name":"The Sky Has Fallen","releaseInfo":"2009"},{"imdb_id":"tt0339149","type":"movie","name":"Falling Sky","releaseInfo":"2002"},{"imdb_id":"tt12330504","type":"movie","name":"Till the Sky Falls Down","releaseInfo":"2022"},{"imdb_id":"tt0118903","type":"movie","name":"Falling Sky","releaseInfo":"1998"}]}
/meta/movie/tt0102288.json {"meta":{"imdb_id":"tt0102288","type":"movie","name":"Let Him Have It","releaseInfo":"1991","imdbRating":"7.1","genres":["Crime","Drama","History"],"cast":["Tom Courtenay","Christopher Eccleston","Eileen Atkins"],"writer":["Neal Purvis","Robert Wade"],"director":["Peter Medak"],"country":"United Kingdom, France","description":"This drama reveals the controversial postwar 1950's London murder trial that sent an intellectually challenged young man to the gallows for a murder he did not "}}
/meta/movie/tt0113189.json {"meta":{"imdb_id":"tt0113189","type":"movie","name":"GoldenEye","releaseInfo":"1995","imdbRating":"7.2","genres":["Action","Adventure","Thriller"],"cast":["Pierce Brosnan","Sean Bean","Izabella Scorupco"],"writer":["Ian Fleming","Michael France","Jeffrey Caine"],"director":["Martin Campbell"],"country":"United Kingdom, United States, Russia","description":"When a powerful secret defense system is stolen, James Bond is assigned to stop a Russian crime syndicate from using it."}}
/meta/movie/tt0114369.json {"meta":{"imdb_id":"tt0114369","type":"movie","name":"Seven","releaseInfo":"1995","imdbRating":"8.6","genres":["Crime","Drama","Mystery"],"cast":["Morgan Freeman","Brad Pitt","Kevin Spacey"],"writer":["Andrew Kevin Walker"],"director":["David Fincher"],"country":"United States","description":"Two detectives try to track down a serial killer who chooses his victims based on the Seven Deadly Sins."}}
/meta/movie/tt0120746.json {"meta":{"imdb_id":"tt0120746","type":"movie","name":"The Mask of Zorro","releaseInfo":"1998","imdbRating":"6.8","genres":["Action","Adventure","Comedy"],"cast":["Antonio Banderas","Anthony Hopkins","Catherine Zeta-Jones"],"writer":["Johnston McCulley","Ted Elliott","Terry Rossio"],"director":["Martin Campbell"],"country":"Germany, Mexico, United States","description":"A young thief seeking revenge for his brother's death is trained by the once-great, aging Zorro, who is pursuing his own vengeance."}}
/meta/movie/tt0134033.json {"meta":{"imdb_id":"tt0134033","type":"movie","name":"Plunkett & Macleane","releaseInfo":"1999","imdbRating":"6.3","genres":["Action","Adventure","Comedy"],"cast":["Robert Carlyle","Jonny Lee Miller","Iain Robertson"],"writer":["Selwyn Roberts","Robert Wade","Neal Purvis"],"director":["Jake Scott"],"country":"United Kingdom","description":"Two robbers are persecuted by the law, whose servants are not much better and even worse."}}
/meta/movie/tt0137523.json {"meta":{"imdb_id":"tt0137523","type":"movie","name":"Fight Club","releaseInfo":"1999","imdbRating":"8.8","genres":["Crime","Drama","Thriller"],"cast":["Brad Pitt","Edward Norton","Meat Loaf"],"writer":["Chuck Palahniuk","Jim Uhls"],"director":["David Fincher"],"country":"United States, Germany","description":"An insomniac office worker and a devil-may-care soap maker form an underground fight club that evolves into much more."}}
/meta/movie/tt0143145.json {"meta":{"imdb_id":"tt0143145","type":"movie","name":"The World Is Not Enough","releaseInfo":"1999","imdbRating":"6.4","genres":["Action","Adventure","Thriller"],"cast":["Pierce Brosnan","Sophie Marceau","Robert Carlyle"],"writer":["Neal Purvis","Robert Wade","Bruce Feirstein"],"director":["Michael Apted"],"country":"United Kingdom, United States, Spain","description":"James Bond uncovers a nuclear plot while protecting an oil heiress from her former kidnapper, an international terrorist who can't feel pain."}}
/meta/movie/tt0169547.json {"meta":{"imdb_id":"tt0169547","type":"movie","name":"American Beauty","releaseInfo":"1999","imdbRating":"8.3","genres":["Drama"],"cast":["Kevin Spacey","Annette Bening","Thora Birch"],"writer":["Alan Ball"],"director":["Sam Mendes"],"country":"United States","description":"A sexually frustrated suburban father has a mid-life crisis after becoming infatuated with his daughter's best friend."}}
/meta/movie/tt0172495.json {"meta":{"imdb_id":"tt0172495","type":"movie","name":"Gladiator","releaseInfo":"2000","imdbRating":"8.5","genres":["Action","Adventure","Drama"],"cast":["Russell Crowe","Joaquin Phoenix","Connie Nielsen"],"writer":["David Franzoni","John Logan","William Nicholson"],"director":["Ridley Scott"],"country":"United Kingdom, Malta, Morocco, United States","description":"A former Roman General sets out to exact vengeance against the corrupt emperor who murdered his family and sent him into slavery."}}
/meta/movie/tt0233105.json {"meta":{"imdb_id":"tt0233105","type":"movie","name":"Semper Fi","releaseInfo":"2001","imdbRating":"5.2","genres":["Action","Drama","TV Movie"],"cast":["Scott Bairstow","Steve Burton","Vicellous Shannon"],"director":["Michael W. Watkins"],"country":"United States","description":"Cliff Truckee refuses a privileged start in life at a top college while other young men are enlisting. On the bus out of Chicago he meets a girl on her way to j"}}
/meta/movie/tt0246460.json {"meta":{"imdb_id":"tt0246460","type":"movie","name":"Die Another Day","releaseInfo":"2002","imdbRating":"6.1","genres":["Action","Adventure","Thriller"],"cast":["Pierce Brosnan","Halle Berry","Rosamund Pike"],"writer":["Ian Fleming","Neal Purvis","Robert Wade"],"director":["Lee Tamahori"],"country":"United Kingdom, United States","description":"James Bond is sent to investigate the connection between a North Korean terrorist and a diamond mogul who's funding the development of an international space we"}}
/meta/movie/tt0257044.json {"meta":{"imdb_id":"tt0257044","type":"movie","name":"Road to Perdition","releaseInfo":"2002","imdbRating":"7.6","genres":["Crime","Drama","Thriller"],"cast":["Tom Hanks","Tyler Hoechlin","Rob Maxey"],"writer":["Max Allan Collins","Richard Piers Rayner","David Self"],"director":["Sam Mendes"],"country":"United States","description":"A mob enforcer's son in 1930s Illinois witnesses a murder, forcing him and his father to take to the road, and his father down a path of redemption and revenge."}}
/meta/movie/tt0274166.json {"meta":{"imdb_id":"tt0274166","type":"movie","name":"Johnny English","releaseInfo":"2003","imdbRating":"6.3","genres":["Action","Adventure","Comedy"],"cast":["Rowan Atkinson","John Malkovich","Natalie Imbruglia"],"writer":["Neal Purvis","Robert Wade","William Davies"],"director":["Peter Howitt"],"country":"United Kingdom, France, Monaco, United States","description":"After a sudden attack on MI7, Johnny English, Britain's most confident, yet unintelligent spy, becomes Britain's only spy."}}
/meta/movie/tt0325710.json {"meta":{"imdb_id":"tt0325710","type":"movie","name":"The Last Samurai","releaseInfo":"2003","imdbRating":"7.8","genres":["Action","Drama"],"cast":["Tom Cruise","Ken Watanabe","Billy Connolly"],"writer":["John Logan","Edward Zwick","Marshall Herskovitz"],"director":["Edward Zwick"],"country":"United States","description":"In 19th century Japan, Nathan Algren, a US army captain, is hired by the Japanese emperor to train his army in the modern warfare techniques. Captain Algren fin"}}
/meta/movie/tt0366452.json {"meta":{"imdb_id":"tt0366452","type":"movie","name":"Flicker","genres":["Drama","Horror","Thriller"],"writer":["Theodore Roszak","Jim Uhls"],"description":"After becoming obsessed with the work of a hack filmmaker, a Los Angeles film student concludes that B movies are part of a plot to obliterate life on Earth. Ba"}}
/meta/movie/tt0375679.json {"meta":{"imdb_id":"tt0375679","type":"movie","name":"Crash","releaseInfo":"2005","imdbRating":"7.7","genres":["Crime","Drama","Thriller"],"cast":["Don Cheadle","Sandra Bullock","Thandiwe Newton"],"writer":["Paul Haggis","Bobby Moresco"],"director":["Paul Haggis"],"country":"United States, Germany","description":"Racial tensions collide in a collection of intertwined stories involving residents of Los Angeles."}}
/meta/movie/tt0381061.json {"meta":{"imdb_id":"tt0381061","type":"movie","name":"Casino Royale","releaseInfo":"2006","imdbRating":"8.0","genres":["Action","Adventure","Thriller"],"cast":["Daniel Craig","Eva Green","Judi Dench"],"writer":["Neal Purvis","Robert Wade","Paul Haggis"],"director":["Martin Campbell"],"country":"United States, United Kingdom, Czech Republic, Germany, Bahamas, Italy","description":"After earning a licence to kill, secret agent James Bond sets out on his first mission as 007. Bond must defeat a private banker funding terrorists in a high-st"}}
/meta/movie/tt0386140.json {"meta":{"imdb_id":"tt0386140","type":"movie","name":"The Legend of Zorro","releaseInfo":"2005","imdbRating":"6.0","genres":["Action","Adventure","Drama"],"cast":["Antonio Banderas","Catherine Zeta-Jones","Rufus Sewell"],"writer":["Roberto Orci","Alex Kurtzman","Ted Elliott"],"director":["Martin Campbell"],"country":"United States","description":"Despite trying to keep his swashbuckling to a minimum, a threat to California's pending statehood causes the adventure-loving Don Alejandro de la Vega and his w"}}
/meta/movie/tt0398273.json {"meta":{"imdb_id":"tt0398273","type":"movie","name":"Postcards from the Future: The Chuck Palahniuk Documentary","releaseInfo":"2003","imdbRating":"7.1","genres":["Documentary"],"cast":["Cori Armes","Alisa Behr","Carla J. Behr"],"director":["Joshua Chaplinsky","Kevin Kölsch","Dennis Widmyer"],"country":"United States","description":"With two new books and two controversial tour, fans can easily say that 2003 proved to be a landmark year for the best selling author Chuck Palahniuk. But what "}}
/meta/movie/tt0405159.json {"meta":{"imdb_id":"tt0405159","type":"movie","name":"Million Dollar Baby","releaseInfo":"2005","imdbRating":"8.1","genres":["Drama","Sport"],"cast":["Hilary Swank","Clint Eastwood","Morgan Freeman"],"writer":["Paul Haggis","F.X. Toole"],"director":["Clint Eastwood"],"country":"United States","description":"Frankie, an ill-tempered old coach, reluctantly agrees to train aspiring boxer Maggie. Impressed with her determination and talent, he helps her become the best"}}
/meta/movie/tt0418209.json {"meta":{"imdb_id":"tt0418209","type":"movie","name":"Sweet Talk","releaseInfo":"2004","imdbRating":"6.8","genres":["Romance"],"writer":["Jim Uhls"],"director":["Paul Boyington"],"description":"A modern phone sex and Internet love story. A frustrated sculptor artist calls a phone sex service on a dare and meets the love of his life. These lovers develo"}}
/meta/movie/tt0418763.json {"meta":{"imdb_id":"tt0418763","type":"movie","name":"Jarhead","releaseInfo":"2005","imdbRating":"7.0","genres":["Biography","Drama","War"],"cast":["Jake Gyllenhaal","Jamie Foxx","Lucas Black"],"writer":["William Broyles Jr.","Anthony Swofford"],"director":["Sam Mendes"],"country":"United Kingdom, Germany, United States","description":"A psychological study of Marine's state of mind during the Gulf War. Told through the eyes of a U.S. Marine sniper who struggles to cope with boredom, a sense o"}}
/meta/movie/tt0478134.json {"meta":{"imdb_id":"tt0478134","type":"movie","name":"In the Valley of Elah","releaseInfo":"2007","imdbRating":"7.1","genres":["Crime","Drama","Mystery"],"cast":["Tommy Lee Jones","Charlize Theron","Jonathan Tucker"],"writer":["Paul Haggis","Mark Boal"],"director":["Paul Haggis"],"country":"United States","description":"A retired military investigator works with a police detective to uncover the truth behind his son's disappearance following his return from a tour of duty in Ir"}}
/meta/movie/tt0489099.json {"meta":{"imdb_id":"tt0489099","type":"movie","name":"Jumper","releaseInfo":"2008","imdbRating":"6.1","genres":["Action","Adventure","Sci-Fi"],"cast":["Hayden Christensen","Samuel L. Jackson","Jamie Bell"],"writer":["David S. Goyer","Jim Uhls","Simon Kinberg"],"director":["Doug Liman"],"country":"Canada, United States","description":"A young man with teleportation abilities suddenly finds himself in the middle of an ancient war between those like him and their sworn annihilators."}}
/meta/movie/tt0830515.json {"meta":{"imdb_id":"tt0830515","type":"movie","name":"Quantum of Solace","releaseInfo":"2008","imdbRating":"6.5","genres":["Action","Adventure","Mystery"],"cast":["Daniel Craig","Olga Kurylenko","Mathieu Amalric"],"writer":["Paul Haggis","Neal Purvis","Robert Wade"],"director":["Marc Forster"],"country":"United Kingdom, United States, Italy","description":"James Bond tries to stop an organisation from eliminating a country's most valuable resource."}}
/meta/movie/tt0959337.json {"meta":{"imdb_id":"tt0959337","type":"movie","name":"Revolutionary Road","releaseInfo":"2009","imdbRating":"7.3","genres":["Drama","Romance"],"cast":["Leonardo DiCaprio","Kate Winslet","Christopher Fitzgerald"],"writer":["Justin Haythe","Richard Yates"],"director":["Sam Mendes"],"country":"United Kingdom, United States","description":"A young couple living in a Connecticut suburb during the mid-1950s struggle to come to terms with their personal problems while trying to raise their two childr"}}
/meta/movie/tt1024715.json {"meta":{"imdb_id":"tt1024715","type":"movie","name":"Choke","releaseInfo":"2008","imdbRating":"6.4","genres":["Comedy","Drama"],"cast":["Sam Rockwell","Anjelica Huston","Kelly Macdonald"],"writer":["Clark Gregg","Chuck Palahniuk"],"director":["Clark Gregg"],"country":"United States","description":"A sex-addicted con-man pays for his mother's hospital bills by playing on the sympathies of those who rescue him from choking to death."}}
/meta/movie/tt1074638.json {"meta":{"imdb_id":"tt1074638","type":"movie","name":"Skyfall","releaseInfo":"2012","imdbRating":"7.8","genres":["Action","Adventure","Thriller"],"cast":["Daniel Craig","Javier Bardem","Naomie Harris"],"writer":["Neal Purvis","Robert Wade","John Logan"],"director":["Sam Mendes"],"country":"United Kingdom, United States, Turkey, China","description":"James Bond's loyalty to M is tested when her past comes back to haunt her. When MI6 comes under attack, 007 must track down and destroy the threat, no matter ho"}}
/meta/movie/tt1127715.json {"meta":{"imdb_id":"tt1127715","type":"movie","name":"Sin Nombre","releaseInfo":"2009","imdbRating":"7.5","genres":["Adventure","Crime","Drama"],"cast":["Paulina Gaitan","Marco Antonio Aguirre","Leonardo Alonso"],"writer":["Cary Joji Fukunaga"],"director":["Cary Joji Fukunaga"],"country":"Mexico","description":"A young Indigenous Honduran girl and a Mestizo-Mexican gangster are united in a journey across the U.S. border."}}
/meta/movie/tt1133985.json {"meta":{"imdb_id":"tt1133985","type":"movie","name":"Green Lantern","releaseInfo":"2011","imdbRating":"5.5","genres":["Action","Adventure","Sci-Fi"],"cast":["Ryan Reynolds","Blake Lively","Peter Sarsgaard"],"writer":["Greg Berlanti","Michael Green","Marc Guggenheim"],"director":["Martin Campbell"],"country":"United States","description":"Reckless test pilot Hal Jordan is granted an alien ring that bestows him with otherworldly powers that inducts him into an intergalactic police force, the Green"}}
/meta/movie/tt11378946.json {"meta":{"imdb_id":"tt11378946","type":"movie","name":"Michael","releaseInfo":"2026","imdbRating":"7.3","genres":["Biography","Drama","History"],"cast":["Jaafar Jackson","Nia Long","Colman Domingo"],"writer":["John Logan"],"director":["Antoine Fuqua"],"country":"United States, Canada, United Kingdom","description":"The early life of musician Michael Jackson, from the discovery of his talent as the lead of the Jackson Five to the artist whose creative ambition fueled a purs"}}
/meta/movie/tt1176740.json {"meta":{"imdb_id":"tt1176740","type":"movie","name":"Away We Go","releaseInfo":"2009","imdbRating":"7.0","genres":["Comedy","Drama","Romance"],"cast":["John Krasinski","Maya Rudolph","Allison Janney"],"writer":["Dave Eggers","Vendela Vida"],"director":["Sam Mendes"],"country":"United States, United Kingdom","description":"A couple expecting their first child travels the U.S. seeking the perfect \"family home.\" They have misadventures and find fresh connections with relatives and o"}}
/meta/movie/tt1202580.json {"meta":{"imdb_id":"tt1202580","type":"movie","name":"Heavy Metal","genres":["Animation","Action","Fantasy","Music","Sci-Fi"],"description":"A series of animated shorts inspired by the 1981 cult-favorite film."}}
/meta/movie/tt1229822.json {"meta":{"imdb_id":"tt1229822","type":"movie","name":"Jane Eyre","releaseInfo":"2011","imdbRating":"7.3","genres":["Drama","Mystery","Romance"],"cast":["Mia Wasikowska","Michael Fassbender","Jamie Bell"],"writer":["Moira Buffini","Charlotte Brontë"],"director":["Cary Joji Fukunaga"],"country":"United Kingdom, United States","description":"A mousy governess who softens the heart of her employer soon discovers that he's hiding a terrible secret."}}
/meta/movie/tt1285016.json {"meta":{"imdb_id":"tt1285016","type":"movie","name":"The Social Network","releaseInfo":"2010","imdbRating":"7.8","genres":["Biography","Drama"],"cast":["Jesse Eisenberg","Andrew Garfield","Justin Timberlake"],"writer":["Aaron Sorkin","Ben Mezrich"],"director":["David Fincher"],"country":"United States","description":"As Harvard student Mark Zuckerberg creates the social networking site that would become known as Facebook, he is sued by the twins who claimed he stole their id"}}
/meta/movie/tt1365050.json {"meta":{"imdb_id":"tt1365050","type":"movie","name":"Beasts of No Nation","releaseInfo":"2015","imdbRating":"7.7","genres":["Drama","War"],"cast":["Abraham Attah","Emmanuel Affadzi","Ricky Adelayitar"],"writer":["Cary Joji Fukunaga","Uzodinma Iweala"],"director":["Cary Joji Fukunaga"],"country":"United States","description":"A drama based on the experiences of Agu, a child soldier fighting in the civil war of an unnamed African country."}}
/meta/movie/tt1396484.json {"meta":{"imdb_id":"tt1396484","type":"movie","name":"It","releaseInfo":"2017","imdbRating":"7.3","genres":["Horror"],"cast":["Bill Skarsgård","Jaeden Martell","Finn Wolfhard"],"writer":["Chase Palmer","Cary Joji Fukunaga","Gary Dauberman"],"director":["Andy Muschietti"],"country":"United States","description":"In the summer of 1989, a group of bullied kids band together to destroy a shape-shifting monster, which disguises itself as a clown and preys on the children of"}}
/meta/movie/tt14502344.json {"meta":{"imdb_id":"tt14502344","type":"movie","name":"They/Them","releaseInfo":"2022","imdbRating":"4.0","genres":["Drama","Horror","Mystery"],"cast":["Kevin Bacon","Theo Germaine","Anna Chlumsky"],"writer":["John Logan"],"director":["John Logan"],"country":"United States","description":"A group of teenagers at an LGBTQ+ conversion camp endures unsettling psychological techniques while being stalked by a mysterious masked killer."}}
/meta/movie/tt1458175.json {"meta":{"imdb_id":"tt1458175","type":"movie","name":"The Next Three Days","releaseInfo":"2010","imdbRating":"7.3","genres":["Action","Crime","Drama"],"cast":["Russell Crowe","Elizabeth Banks","Liam Neeson"],"writer":["Paul Haggis","Fred Cavayé","Guillaume Lemans"],"director":["Paul Haggis"],"country":"United States, France, Colombia","description":"A married couple's life is turned upside down when the wife is accused of a murder."}}
/meta/movie/tt1512746.json {"meta":{"imdb_id":"tt1512746","type":"movie","name":"Chinatown Film Project","releaseInfo":"2009","imdbRating":"5.7","genres":["Comedy","Drama"],"cast":["Brian Yang"],"director":["Wayne Wang","Patty Chang","Jem Cohen","Sam Pollard"],"country":"United States","description":"Chinatown is an evocative place. It exists in our cities, in our imaginations, on our television screens, and in our memories. It is at once a sprawling, vibran"}}
/meta/movie/tt15737340.json {"meta":{"type":"movie","name":"007: The Daniel Craig Years","releaseInfo":"2021","imdbRating":"6.7","country":"United Kingdom","description":"As Daniel Craig prepares to bow out as 007, look back at his five films in the lead role, with a behind-the-scenes look at how the movies were made."}}
/meta/movie/tt1615160.json {"meta":{"imdb_id":"tt1615160","type":"movie","name":"The Foreigner","releaseInfo":"2017","imdbRating":"7.0","genres":["Action","Crime","Thriller"],"cast":["Katie Leung","Jackie Chan","Rufus Jones"],"writer":["David Marconi","Stephen Leather"],"director":["Martin Campbell"],"country":"United Kingdom, China, United States, India, Switzerland","description":"A humble businessman with a buried past seeks justice when his daughter is killed in an act of terrorism. A cat-and-mouse conflict ensues with a government offi"}}
/meta/movie/tt1634122.json {"meta":{"imdb_id":"tt1634122","type":"movie","name":"Johnny English Reborn","releaseInfo":"2011","imdbRating":"6.3","genres":["Action","Adventure","Comedy"],"cast":["Rowan Atkinson","Rosamund Pike","Dominic West"],"writer":["Hamish McColl","William Davies","Neal Purvis"],"director":["Oliver Parker"],"country":"United Kingdom, France, United States","description":"Johnny English goes up against international assassins hunting down Chinese Premier Xiang Ping."}}
/meta/movie/tt1711378.json {"meta":{"imdb_id":"tt1711378","type":"movie","name":"Untitled Neal Purvis/Robert Wade Project","genres":["Action","Thriller"],"writer":["Neal Purvis","Robert Wade"],"description":"A seasoned anthropologist travels to the Sahara in order to clear a former subject's name in a case of terrorism."}}
/meta/movie/tt2267998.json {"meta":{"imdb_id":"tt2267998","type":"movie","name":"Gone Girl","releaseInfo":"2014","imdbRating":"8.1","genres":["Drama","Mystery","Thriller"],"cast":["Ben Affleck","Rosamund Pike","Neil Patrick Harris"],"writer":["Gillian Flynn"],"director":["David Fincher"],"country":"United States","description":"The husband of a missing woman becomes the main suspect in her disappearance."}}
/meta/movie/tt2379713.json {"meta":{"imdb_id":"tt2379713","type":"movie","name":"Spectre","releaseInfo":"2015","imdbRating":"6.8","genres":["Action","Adventure","Thriller"],"cast":["Daniel Craig","Christoph Waltz","Léa Seydoux"],"writer":["John Logan","Neal Purvis","Robert Wade"],"director":["Sam Mendes"],"country":"United Kingdom, United States, Morocco, Italy, Austria, Canada, Mexico","description":"A cryptic message from James Bond's past sends him on a trail to uncover the existence of a sinister organisation named SPECTRE. With a new threat dawning, Bond"}}
/meta/movie/tt2382320.json {"meta":{"imdb_id":"tt2382320","type":"movie","name":"No Time to Die","releaseInfo":"2021","imdbRating":"7.3","genres":["Action","Adventure","Thriller"],"cast":["Daniel Craig","Ana de Armas","Rami Malek"],"writer":["Neal Purvis","Robert Wade","Cary Joji Fukunaga"],"director":["Cary Joji Fukunaga"],"country":"United Kingdom, United States","description":"James Bond has left active service. His peace is short-lived when Felix Leiter, an old friend from the CIA, turns up asking for help, leading Bond onto the trai"}}
/meta/movie/tt27812086.json {"meta":{"imdb_id":"tt27812086","type":"movie","name":"Cleaner","releaseInfo":"2025","imdbRating":"5.2","genres":["Action","Drama","Thriller"],"cast":["Daisy Ridley","Taz Skylar","Clive Owen"],"writer":["Simon Uttley","Paul Andrew Williams","Matthew Orton"],"director":["Martin Campbell"],"country":"United Kingdom","description":"Criminal activists hijack a gala, taking 300 hostages. One extremist plans mass murder as a message to the world. An Ex-soldier turned window cleaner now works "}}
/meta/movie/tt3279350.json {"meta":{"imdb_id":"tt3279350","type":"movie","name":"Blood on Snow","releaseInfo":"2026","genres":["Crime","Thriller"],"cast":["Aaron Taylor-Johnson","Benedict Cumberbatch","Ben Mendelsohn"],"director":["Cary Joji Fukunaga"],"country":"United States","description":"A hit man falls for his client's wife, who happens to be the target of the assassin's latest assignment."}}
/meta/movie/tt3479858.json {"meta":{"imdb_id":"tt3479858","type":"movie","name":"The Royal Bengal Tiger","releaseInfo":"2014","imdbRating":"6.8","genres":["Thriller"],"cast":["Jeet","Abir Chatterjee","Priyanka Sarkar"],"writer":["Rajesh Ganguly","Chuck Palahniuk","Neeraj Pandey"],"director":["Rajesh Ganguly"],"country":"India","description":"A soft spoken, timid person changes drastically after he comes across his old friend ."}}
/meta/movie/tt36948232.json {"meta":{"imdb_id":"tt36948232","type":"movie","name":"Just Play Dead","releaseInfo":"2026","imdbRating":"7.5","genres":["Crime","Thriller"],"cast":["Samuel L. Jackson","Eva Green","Eoin Macken"],"writer":["Dan Gordon"],"director":["Martin Campbell"],"country":"United Kingdom, Spain, Bulgaria","description":"A criminal plans to fake his death for insurance money while framing his wife's lover. His wife plots to kill him for real and take it all. Both race to outmane"}}
/meta/movie/tt3890144.json {"meta":{"imdb_id":"tt3890144","type":"movie","name":"Temple of Art","releaseInfo":"2018","imdbRating":"5.6","genres":["Documentary"],"cast":["Kevin Smith","Neil Gaiman","Chuck Palahniuk"],"writer":["Allan Amato","Olga Nunes"],"director":["Allan Amato","Olga Nunes"],"country":"United States, United Kingdom","description":"A documentary that explores what it means to be an artist and why it's important to pursue your passion- even in the face of failure."}}
/meta/movie/tt42721599.json {"meta":{"imdb_id":"tt42721599","type":"movie","name":"Untitled Sam Mendes Beatles Project","releaseInfo":"2028","genres":["Biography","Music"],"cast":["Joseph Quinn","James Norton"],"writer":["Jack Thorne"],"director":["Sam Mendes"]}}
/meta/movie/tt8579674.json {"meta":{"imdb_id":"tt8579674","type":"movie","name":"1917","releaseInfo":"2020","imdbRating":"8.2","genres":["Drama","War"],"cast":["Dean-Charles Chapman","George MacKay","Daniel Mays"],"writer":["Sam Mendes","Krysty Wilson-Cairns"],"director":["Sam Mendes"],"country":"United Kingdom, India, Spain, South Korea, United States","description":"April 6th, 1917. As an infantry battalion assembles to wage war deep in enemy territory, two soldiers are assigned to race against time and deliver a message th"}}`

const CINEMETA = new Map(
  RECORDED_CINEMETA.trim()
    .split('\n')
    .map((line) => {
      const at = line.indexOf(' ')
      return [line.slice(0, at), JSON.parse(line.slice(at + 1))]
    })
)

const FIGHT_CLUB_EXPECTED = [
  'tt0114369',
  'tt2267998',
  'tt32430579',
  'tt1285016',
  'tt0068646',
  'tt0113277',
  'tt1392214',
  'tt30144839',
  'tt29028515',
  'tt0111161',
  'tt3479858',
  'tt33296751'
]

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const isWikidata = (url) => /^https:\/\/query(-next)?\.wikidata\.org\//.test(url)

// Cinemeta answers after a few ms, like a fast network. `searchDown` fails every Cinemeta
// search after a delay (a timeout); `cinemetaDown` fails every Cinemeta request; `onlySeed`
// fails every Cinemeta request except that title's own metadata; `seedAndGenres` does the
// same but keeps the genre catalogs; `genreDelayMs` slows genre catalog requests. `wikidata`
// overrides the Wikidata answer: { status, headers, delayMs }, read on every request.
function recordedHttp({
  searchDown = false,
  cinemetaDown = false,
  onlySeed = '',
  seedAndGenres = '',
  genreDelayMs = 0,
  wikidata = {},
  onRequest
} = {}) {
  const requests = []
  const httpJsonFn = async (url) => {
    requests.push(url)
    onRequest?.(url)
    if (isWikidata(url)) {
      if (wikidata.delayMs) await sleep(wikidata.delayMs)
      const status = wikidata.status ?? 200
      if (status !== 200) return { status, headers: wikidata.headers || {}, data: null }
      const seed = /P345 "(tt\d+)"/.exec(decodeURIComponent(url))?.[1]
      const bindings = (RECORDED_WIKIDATA[seed] || []).map(
        ([imdb, label, year, seedYear, shared]) => ({
          imdb: { type: 'literal', value: imdb },
          label: { type: 'literal', value: label },
          year: { type: 'literal', value: String(year) },
          seedYear: { type: 'literal', value: String(seedYear) },
          sharedCast: { type: 'literal', value: String(shared) }
        })
      )
      return { status: 200, headers: {}, data: { results: { bindings } } }
    }
    const keep = onlySeed || seedAndGenres
    const seedOnlyMiss =
      keep &&
      !url.endsWith(`/meta/movie/${keep}.json`) &&
      !(seedAndGenres && url.includes('/genre='))
    const slowGenre = genreDelayMs && url.includes('/genre=')
    await sleep(
      slowGenre ? genreDelayMs : (searchDown && url.includes('/search=')) || seedOnlyMiss ? 20 : 2
    )
    if (cinemetaDown || seedOnlyMiss || (searchDown && url.includes('/search='))) {
      return { status: 0, data: null }
    }
    const body = CINEMETA.get(url.replace('https://v3-cinemeta.strem.io', ''))
    return body ? { status: 200, data: body } : { status: 404, data: null }
  }
  return { httpJsonFn, requests }
}

async function similarIds(imdbId, opts, limit = 10) {
  const engine = createSimilarEngine({ httpJsonFn: recordedHttp(opts).httpJsonFn })
  const res = await engine.similar(imdbId, { type: 'movie', limit })
  return res.items.map((item) => item.imdbId)
}

function assertOtherCraigFilmsLead(seed, ids) {
  const top5 = ids.slice(0, 5)
  for (const id of CRAIG_BOND.filter((x) => x !== seed)) {
    assert.ok(top5.includes(id), `${seed}: ${id} missing from top 5 (${top5.join(', ')})`)
  }
}

for (const seed of [CASINO_ROYALE, SKYFALL, NO_TIME_TO_DIE]) {
  test(`${seed} lists the other Daniel Craig Bond films in its top 5`, async () => {
    assertOtherCraigFilmsLead(seed, await similarIds(seed))
  })

  test(`${seed} keeps the other Craig films in its top 5 when Cinemeta search times out`, async () => {
    // Without search hits the only Cinemeta candidates are the genre top lists, which hold no
    // Quantum of Solace or Spectre. The film-series lookup must still bring the series in.
    assertOtherCraigFilmsLead(seed, await similarIds(seed, { searchDown: true }))
  })
}

test('an unreachable Cinemeta still yields the film series instead of an empty list', async () => {
  // An empty engine list sends every client to its genre-row fallback, which never holds
  // Quantum of Solace or Spectre. Without Cinemeta cast lists, Wikidata's shared-cast count
  // is the only order, so only the two closest-linked films are pinned.
  const engine = createSimilarEngine({
    httpJsonFn: recordedHttp({ cinemetaDown: true }).httpJsonFn
  })
  const res = await engine.similar(CASINO_ROYALE, { type: 'movie' })
  const ids = res.items.map((item) => item.imdbId)
  const top5 = ids.slice(0, 5)
  assert.ok(top5.includes(QUANTUM_OF_SOLACE), `top 5 was ${top5.join(', ')}`)
  assert.ok(top5.includes(SPECTRE), `top 5 was ${top5.join(', ')}`)
  assert.ok(ids.length <= 6, `series-only list is capped, got ${ids.length}`)
  assert.equal(res.items.find((item) => item.imdbId === SPECTRE)?.title, 'Spectre')
})

test('a long film series fills at most 6 places, and the same-era films lead', async () => {
  const series = new Set(RECORDED_WIKIDATA[CASINO_ROYALE].map(([id]) => id))
  const ids = await similarIds(CASINO_ROYALE, {}, 60)
  const members = ids.filter((id) => series.has(id))
  assert.ok(members.length <= 6, `series members in the list: ${members.join(', ')}`)
  assert.deepEqual(new Set(ids.slice(0, 4)), new Set(CRAIG_BOND.filter((x) => x !== CASINO_ROYALE)))
})

test('equal series scores break ties by series order, not by IMDb ID', () => {
  const seed = {
    imdb_id: 'tt0000100',
    type: 'movie',
    name: 'Seed',
    releaseInfo: '2006',
    genres: ['Action']
  }
  const member = (id, year, order) => ({
    meta: {
      imdb_id: id,
      type: 'movie',
      name: `Film ${id}`,
      releaseInfo: String(year),
      genres: ['Action']
    },
    signals: new Set([`series:1:${order}`])
  })
  // tt0000001 is 7 years from the seed and ordered second; tt0000002 is 1 year away and first.
  const ranked = rankSimilarCandidates(seed, [
    member('tt0000001', 2013, 1),
    member('tt0000002', 2007, 0)
  ])
  assert.deepEqual(
    ranked.map((item) => item.imdbId),
    ['tt0000002', 'tt0000001']
  )
})

test('a slow Wikidata answer does not delay Similar; the next open picks the series up', async () => {
  let now = Date.UTC(2026, 11, 5)
  const { httpJsonFn, requests } = recordedHttp({ searchDown: true, wikidata: { delayMs: 300 } })
  const engine = createSimilarEngine({ httpJsonFn, getNow: () => now })
  const started = Date.now()
  const first = await engine.similar(CASINO_ROYALE, { type: 'movie' })
  assert.ok(Date.now() - started < 250, `first answer took ${Date.now() - started} ms`)
  assert.ok(!first.items.some((item) => item.imdbId === SPECTRE), 'first answer had no series yet')
  await sleep(350)
  now += 61_000
  const second = await engine.similar(CASINO_ROYALE, { type: 'movie' })
  assertOtherCraigFilmsLead(
    CASINO_ROYALE,
    second.items.map((item) => item.imdbId)
  )
  assert.equal(requests.filter(isWikidata).length, 1, 'the lookup answer is cached')
})

test('HTTP 429 from Wikidata starts a cooldown that honors Retry-After', async () => {
  let now = Date.UTC(2026, 11, 5)
  const { httpJsonFn, requests } = recordedHttp({
    wikidata: { status: 429, headers: { 'retry-after': '120' } }
  })
  const engine = createSimilarEngine({ httpJsonFn, getNow: () => now })
  await engine.similar(CASINO_ROYALE, { type: 'movie' })
  assert.equal(requests.filter(isWikidata).length, 1)
  now += 60_000
  await engine.similar(SKYFALL, { type: 'movie' })
  assert.equal(requests.filter(isWikidata).length, 1, 'no request during the cooldown')
  now += 61_000
  await engine.similar(NO_TIME_TO_DIE, { type: 'movie' })
  assert.equal(requests.filter(isWikidata).length, 2, 'requests resume after Retry-After')
})

test('privacy that turns on during the seed fetch stops the Wikidata lookup and later stages', async () => {
  const run = async (flip) => {
    let blocked = false
    const { httpJsonFn, requests } = recordedHttp({
      onRequest: (url) => {
        if (flip && url.includes(`/meta/movie/${CASINO_ROYALE}.json`)) blocked = true
      }
    })
    const engine = createSimilarEngine({ httpJsonFn, isClearnetBlocked: () => blocked })
    const res = await engine.similar(CASINO_ROYALE, { type: 'movie' })
    return { res, requests }
  }
  const control = await run(false)
  assert.equal(control.requests.filter(isWikidata).length, 1, 'control sends the lookup')
  assert.ok(control.res.items.length > 0)

  const flipped = await run(true)
  assert.deepEqual(flipped.requests.filter(isWikidata), [])
  assert.deepEqual(flipped.requests, [
    `https://v3-cinemeta.strem.io/meta/movie/${CASINO_ROYALE}.json`
  ])
  assert.deepEqual(flipped.res.items, [])
  assert.equal(flipped.res.source, 'p2p-only')
})

test('the privacy gate can refuse a redirect hop', async () => {
  const hits = []
  const server = createServer((req, res) => {
    hits.push(req.url)
    if (req.url === '/start') {
      res.writeHead(302, { location: '/next' })
      res.end()
    } else {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const url = `http://127.0.0.1:${server.address().port}/start`
    await assert.rejects(
      httpFetch(url, { allowPrivate: true, allowSend: (u) => !u.endsWith('/next') }),
      /blocked by privacy policy/
    )
    assert.deepEqual(hits, ['/start'])
    const ok = await httpFetch(url, { allowPrivate: true, allowSend: () => true })
    assert.equal(ok.status, 200)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('the privacy gate can refuse the stale keep-alive retry', async () => {
  // The pooled socket dies before the second answer, and the privacy switch turns on while
  // that request is in flight: the retry must not send the URL again.
  let blocked = false
  const hits = []
  const server = createServer((req, res) => {
    hits.push(req.url)
    if (hits.length === 2) {
      blocked = true
      req.socket.destroy()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const agent = { http: new Agent({ keepAlive: true }) }
  try {
    const url = `http://127.0.0.1:${server.address().port}/meta/movie/${CASINO_ROYALE}.json`
    const opts = { allowPrivate: true, agent, allowSend: () => !blocked }
    assert.equal((await httpFetch(url, opts)).status, 200)
    await assert.rejects(httpFetch(url, opts))
    assert.equal(hits.length, 2, 'no retry after the privacy switch turned on')
  } finally {
    agent.http.destroy()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('Fight Club (no film series) keeps the same Similar list', async () => {
  // Expected list: the engine before the film-series lookup, on the same recorded responses.
  assert.deepEqual(await similarIds(FIGHT_CLUB, {}, 12), FIGHT_CLUB_EXPECTED)
})

test('the film-series lookup stays off when clearnet metadata is blocked', async () => {
  const { httpJsonFn, requests } = recordedHttp()
  const engine = createSimilarEngine({ httpJsonFn, isClearnetBlocked: () => true })
  const res = await engine.similar(CASINO_ROYALE, { type: 'movie' })
  assert.deepEqual(res.items, [])
  assert.deepEqual(requests, [])
})

for (const [label, wikidata, recoverAfterMs] of [
  ['HTTP 429 with Retry-After', { status: 429, headers: { 'retry-after': '120' } }, 121_000],
  ['a transport failure', { status: 0 }, 61_000]
]) {
  test(`after ${label}, the list is provisional and the same title gets the series on recovery`, async () => {
    let now = Date.UTC(2026, 11, 5)
    const outage = { ...wikidata }
    const { httpJsonFn } = recordedHttp({ wikidata: outage })
    const engine = createSimilarEngine({ httpJsonFn, getNow: () => now })
    const first = await engine.similar(CASINO_ROYALE, { type: 'movie' })
    assert.equal(first.provisional, true, 'a failed lookup must not look final to clients')
    outage.status = 200
    now += recoverAfterMs
    const again = await engine.similar(CASINO_ROYALE, { type: 'movie' })
    assertOtherCraigFilmsLead(
      CASINO_ROYALE,
      again.items.map((item) => item.imdbId)
    )
    assert.equal(again.provisional, undefined, 'a final answer is not provisional')
  })
}

for (const [label, timing] of [
  ['Wikidata answers first', {}],
  [
    'Wikidata answers after search but before the genre catalogs',
    { wikidata: { delayMs: 60 }, genreDelayMs: 150 }
  ],
  // Search and enrichment fail, but the genre rows still give a nonempty unrelated list.
  ['the genre catalogs still load', { seedAndGenres: CASINO_ROYALE }]
]) {
  test(`a reachable engine whose candidate sources fail still returns the known series (${label})`, async () => {
    // Seed metadata loads, but search, catalogs and enrichment fail: series stubs carry no
    // genres and cannot score, so the engine used to return an empty list.
    const engine = createSimilarEngine({
      httpJsonFn: recordedHttp({ onlySeed: CASINO_ROYALE, ...timing }).httpJsonFn
    })
    const res = await engine.similar(CASINO_ROYALE, { type: 'movie' })
    const top5 = res.items.slice(0, 5).map((item) => item.imdbId)
    assert.ok(top5.includes(QUANTUM_OF_SOLACE), `top 5 was ${top5.join(', ')}`)
    assert.ok(top5.includes(SPECTRE), `top 5 was ${top5.join(', ')}`)
    assert.equal(res.provisional, true, 'a degraded list is not final')
  })
}

// Engine over titles Cinemeta does not know (seed miss), with Wikidata answers scripted in
// request order: { status, headers, delayMs }.
function scriptedWikidataEngine(answer) {
  let now = Date.UTC(2026, 11, 5)
  let count = 0
  const httpJsonFn = async (url) => {
    if (!isWikidata(url)) {
      await sleep(2)
      return { status: 404, data: null }
    }
    const { status = 200, headers = {}, delayMs = 0 } = answer(++count)
    if (delayMs) await sleep(delayMs)
    return { status, headers, data: status === 200 ? { results: { bindings: [] } } : null }
  }
  const engine = createSimilarEngine({ httpJsonFn, getNow: () => now })
  return { engine, wikidataRequests: () => count, advance: (ms) => (now += ms) }
}

const UNKNOWN_IDS = ['tt0000001', 'tt0000002', 'tt0000003', 'tt0000004', 'tt0000005', 'tt0000006']

test('a cold burst of distinct titles stays under the Wikidata rate limit without queueing', async () => {
  const { engine, wikidataRequests, advance } = scriptedWikidataEngine(() => ({}))
  await Promise.all(UNKNOWN_IDS.map((id) => engine.similar(id, { type: 'movie' })))
  assert.equal(wikidataRequests(), 4, 'at most 4 new lookups per second, the rest skipped')
  advance(1000)
  await engine.similar(UNKNOWN_IDS[4], { type: 'movie' })
  assert.equal(wikidataRequests(), 5, 'the next second admits a skipped title')
})

test('a shorter Retry-After never shortens a longer cooldown', async () => {
  // Two outstanding lookups: the 120 s answer arrives first, the 10 s answer second.
  const answers = [
    { status: 429, headers: { 'retry-after': '120' }, delayMs: 5 },
    { status: 429, headers: { 'retry-after': '10' }, delayMs: 30 }
  ]
  const { engine, wikidataRequests, advance } = scriptedWikidataEngine((n) => answers[n - 1] || {})
  await Promise.all(UNKNOWN_IDS.slice(0, 2).map((id) => engine.similar(id, { type: 'movie' })))
  assert.equal(wikidataRequests(), 2)
  advance(30_000)
  await engine.similar(UNKNOWN_IDS[2], { type: 'movie' })
  assert.equal(wikidataRequests(), 2, 'no request while the 120 s cooldown runs')
})

for (const [label, retryAfter] of [
  ['delta seconds', () => '7200'],
  ['an HTTP date', (now) => new Date(now + 7200_000).toUTCString()]
]) {
  test(`a valid Retry-After over one hour is honored in full (${label})`, async () => {
    let start = 0
    const { engine, wikidataRequests, advance } = scriptedWikidataEngine((n) =>
      n === 1 ? { status: 429, headers: { 'retry-after': retryAfter(start) } } : {}
    )
    start = advance(0)
    await engine.similar(UNKNOWN_IDS[0], { type: 'movie' })
    assert.equal(wikidataRequests(), 1)
    advance(3_601_000)
    await engine.similar(UNKNOWN_IDS[1], { type: 'movie' })
    assert.equal(wikidataRequests(), 1, 'no request one hour into a two-hour wait')
    advance(3_600_000)
    await engine.similar(UNKNOWN_IDS[2], { type: 'movie' })
    assert.equal(wikidataRequests(), 2, 'the lookup resumes after the full wait')
  })
}

test('a fast seed miss does not wait out a slow Wikidata lookup', async () => {
  const { httpJsonFn, requests } = recordedHttp({ cinemetaDown: true, wikidata: { delayMs: 1800 } })
  const engine = createSimilarEngine({ httpJsonFn })
  const started = Date.now()
  const first = await engine.similar(CASINO_ROYALE, { type: 'movie' })
  const took = Date.now() - started
  assert.ok(took < 1500, `the seed miss waited ${took} ms`)
  assert.deepEqual(first.items, [])
  assert.equal(first.provisional, true)
  // The late answer still fills the lookup cache for the next open.
  await sleep(1800 - took + 100)
  const second = await engine.similar(CASINO_ROYALE, { type: 'movie' })
  assert.ok(second.items.some((item) => item.imdbId === SPECTRE))
  assert.equal(requests.filter(isWikidata).length, 1)
})

test('one request deadline covers every redirect hop', async () => {
  const server = createServer((req, res) => {
    setTimeout(() => {
      if (req.url === '/start') {
        res.writeHead(302, { location: '/next' })
        res.end()
      } else {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{}')
      }
    }, 250)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const url = `http://127.0.0.1:${server.address().port}/start`
    // Each hop alone fits in 400 ms; both together do not.
    await assert.rejects(
      httpFetch(url, { allowPrivate: true, allowSend: () => true, timeoutMs: 400 }),
      /timed out/
    )
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
})
