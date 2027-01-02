// The golden paths and the tasks of the plan, each with everything that it asks for as a check with a name of its own. A check
// names the tests that show it. `replay.mjs` runs them, and refuses to pass a check whose test is gone or is left out.
const of = kind => (file, title, count) => ({ kind, file, title, ...count && { count } });
/** In companion-ui/src/lib/embodiment, in app/src, in contracts, in proof/numbers, in this package and in companion-ui/e2e. */
const [engine, app, contracts, numbers, node, e2e] = ['engine', 'app', 'contracts', 'numbers', 'node', 'browser'].map(of);
const [stage, page, world, headset, golden] = ['embodiment-stage', 'embodiment-app', 'embodied-world', 'embodied-immersive', 'embodiment-golden'].map(name => title => e2e(`${name}.spec.ts`, title));
/** Only on the screens that the numbers are for. */
const rates = (file, title, count = 4) => numbers(file, `${title}, at %i Hz`, count);

const tests = (name, ...wanted) => ({ name, tests: wanted });
/** Nobody can say this without the thing in their hands. */
const device = (name, what) => ({ name, device: what });
/** Shown by another command, which writes evidence of its own. */
const shownBy = (name, evidence) => ({ name, evidence });

const contract = contracts('contracts.test.ts', 'takes every example, by the schema and by the engine', 16);
const refusals = contracts('contracts.test.ts', 'refuses %s', 100);
const INTERRUPTED = rates('speech.test.ts', 'a line is interrupted with an open mouth, and the next one is the only one heard');
/** Each of these watches every step and picture for numbers that are none, bones that grow and limbs that flip. */
const REACHES = ['a wrist is dragged while both feet are planted', 'two hands are pulled further than they reach, along straight arms', 'a desk is in the way of a forearm and then is not', 'a hand is let go while the gesture below it changes', 'the simulation of an arm loses its numbers after a late picture'].map(title => rates('posing.test.ts', title));
const POSE_BACK = rates('posing.test.ts', 'a pose with two pins is saved, given up and taken again');
const SEATED = rates('room.test.ts', 'she sits down, gets up, is interrupted halfway down and goes back to the desk');
const FENCED = rates('room.test.ts', 'a fence keeps her from the bench until it is gone');
const DESK_MET = rates('room.test.ts', "an arm moved by ${forces ? 'forces' : 'the pose'} meets the desk, and every touch ends", 8);
const ONLY_MINE = node('peer/peer.test.mjs', 'lets in only the right page with the right token, and each token once');
const SAMPLE_OPENS = page('shows her in a furnished room, without asking anybody else for anything');

export const SCENARIOS = [
  { id: 'G01', title: 'Cold start, then a restart without a network', checks: [
    tests('nothing is fetched from elsewhere, and no model that thinks is needed', SAMPLE_OPENS),
    tests('a furnished room is seen', SAMPLE_OPENS),
    tests('she is clothed', engine('wardrobe/wardrobe.test.ts', 'never leave her without the jumper, tights and boots she always wears, not even between two pictures')),
    tests('the controls of the page work', page('is silent until somebody asks for sound, and then says a line to its end')),
    tests('all of it again with the network gone', page('goes on without a network')),
    tests('nobody is asked for a microphone', golden('never asks for a microphone, a camera or a place')),
  ] },
  { id: 'G02', title: 'A full figure, a sparse one, then one that is broken', checks: [
    tests('left is left', node('sample/make-figure.test.mjs', 'one look from the front says which side is which: stripes on her left wrist, clips on her left, a nose and two pupils'), engine('rig/rig.test.ts', 'stands up in %s with its arms held out, facing the viewer')),
    tests('the soles are on the floor', node('sample/make-figure.test.mjs', 'she stands on the ground, 1.55 m tall, with her arms spread')),
    tests('a figure without eyes that turn or lips that move still lives', page('shows somebody new as a preview that can be taken back or kept'), engine('wardrobe/wardrobe.test.ts', 'the sparse figure stands, breathes and looks, without eyes that turn or lips that move'), engine('sidecars/sidecars.test.ts', 'takes a figure without eye bones and mouth shapes, and says so')),
    tests('a broken one leaves who was there', page('refuses a broken figure and a broken world, and keeps what was there'), stage('gives back everything of a figure that could not be read, early or late, and keeps the one before')),
    tests('a file fetches nothing', engine('load-model.test.ts', 'rejects external model data without making any fetch'), engine('model-file.test.ts', 'blocks network resource loading even after inspection')),
  ] },
  { id: 'G03', title: 'Smile, blink, speak, interrupt, speak again', checks: [
    tests('of twenty cues 95 in 100 are seen within 80 ms of being heard', rates('speech.test.ts', 'twenty cues are seen when they are heard, also across a late picture'), engine('wardrobe/scenario.test.ts', 'moves her lips with what is heard: twenty cues, 95 of 100 within 80 ms')),
    tests('the mouth lets go within 100 ms', INTERRUPTED),
    tests('no old line sounds again', INTERRUPTED, engine('speech/speech.test.ts', 'never lets an old line sound again')),
    tests('she smiles and blinks while she speaks', engine('face-rig.test.ts', 'lets speech take the lips and leaves the brows to the feeling'), engine('companion.test.ts', 'shows the face of a clip instead of her own, and still blinks and talks')),
    tests('a figure without lips shows the words', engine('wardrobe/scenario.test.ts', 'shows the words of a figure that has no lips, also when they are heard')),
    device('what a camera and a microphone record of the mark and of the sound lies together', 'a device with its own screen and loudspeaker, recorded from outside'),
  ] },
  { id: 'G04', title: 'A reach with both ankles planted, on screens of 30, 60, 72 and 90 Hz', checks: [
    tests('ankles within 10 mm throughout, the hand within 20 mm after half a second', rates('posing.test.ts', 'a wrist is dragged while both feet are planted')),
    tests('two hands out of reach along straight arms hold what they can, and the rest is told', REACHES[1]),
    tests('no number that is none, in any step or picture', ...REACHES),
    tests('no elbow or knee flips', ...REACHES),
    tests('no bone grows by more than 0.1 %', ...REACHES),
    tests('a desk stops the forearm, and without it the hand arrives', rates('posing.test.ts', 'a desk is in the way of a forearm and then is not')),
    tests('a hand that is let go returns to the gesture below it, and pins stay', rates('posing.test.ts', 'a hand is let go while the gesture below it changes')),
    tests('a late picture is caught up within bounds, and a simulation without numbers leaves no joint behind', REACHES[4]),
    tests('whoever loses the pointer, the finger or the hand holds nothing any more', engine('editing/pose-editing.test.ts', 'takes a drag back exactly once on %s and tells nobody'), engine('reach/handling.test.ts', 'gives a pinned hand back to its pin on %s')),
  ] },
  { id: 'G05', title: 'Save a pose, give it up, load it, and try it on somebody else', checks: [
    tests('every joint within 0.5°', POSE_BACK),
    tests('the root within 1 mm', POSE_BACK),
    tests('the same pins', POSE_BACK),
    tests('it comes back from a file', engine('state.test.ts', 'reads back to the last digit what it has written, however often'), app('editors/panels.test.tsx', 'exports a pose that it can import again, with both of its pins')),
    tests('a pose for somebody else is refused whole', engine('reach/posing.test.ts', 'says for which figure it was made, and leaves a held pose untouched when another one is refused'), engine('reach/posing.test.ts', 'is refused as a whole when anything in it is wrong')),
  ] },
  { id: 'G06', title: 'Sit, look, be interrupted, stand, find the way blocked, and try again', checks: [
    tests('planted feet do not slide', SEATED),
    tests('no wall is crossed', SEATED, engine('world/travel.test.ts', 'goes around what stands in the way, and through no wall')),
    tests('a blocked way is said to be blocked', FENCED),
    tests('the way is taken once it is free', FENCED),
    tests('every request ends once', engine('actions/scheduler.test.ts', 'keeps its promises through thousands of random steps (%i)'), engine('actions/on-stage.test.ts', 'sends her to the anchors of the room, and says what came of it')),
    tests('she looks while she sits', engine('world/travel.test.ts', 'looks at a place, as far as her neck goes, and stands elsewhere only while she has the room'), engine('world/travel.test.ts', 'lets %s wave and reach on a seat without leaving it')),
    tests('the same in a browser', world('walks, carries, sits, is interrupted, finds a way, changes clothes, and is the same after a reload')),
  ] },
  { id: 'G07', title: 'Both conversations, broken messages, and a line that is cut off', checks: [
    tests('the conversations go as they are written', engine('actions/bridge.test.ts', 'greets, tells what she can do, and replays the same conversation word for word')),
    tests('what is broken is refused, cancelled or failed as it should be', engine('actions/bridge.test.ts', 'answers what cannot be used with the number of the message, and goes on'), node('peer/peer.test.mjs', 'hangs up on ${name}, and whoever waits for an outcome hears of it', 8)),
    tests('a controller that is lost in the middle of a line silences her', engine('actions/socket.test.ts', 'falls silent when the controller is lost in the middle of a line, and begins anew with the next one')),
    tests('nothing is done twice', engine('actions/scheduler.test.ts', 'takes 4096 ids a session'), engine('actions/scheduler.test.ts', 'keeps its promises through thousands of random steps (%i)')),
    tests('no token, words or sound in any log', engine('actions/bridge.test.ts', 'writes nothing to the console, and keeps no token'), page('is directed by a controller only as far as the person allows, and keeps its token nowhere')),
    tests('whoever connects again begins with nothing', engine('actions/bridge.test.ts', 'lets her fall silent when the controller is lost in the middle of a line, and starts clean with the next')),
  ] },
  { id: 'G08', title: 'Fetch the cup and put it down, also with shorter arms', checks: [
    tests('either hand fetches it, holds it alone and puts it down', rates('room.test.ts', 'either hand takes the cup and puts it down, also with shorter arms')),
    tests('one hand at a time', engine('objects/carrier.test.ts', 'gives a cup to one hand only')),
    tests('out of reach is a failure, and the cup stays where it is', rates('room.test.ts', 'arms that are far too short fail, and the cup stays')),
    tests('at a press of a button in the app', page('gives up a pose to fetch a cup, and finds it where it stood after a reload')),
  ] },
  { id: 'G09', title: 'An arm against the desk, led by the pose and by forces', checks: [
    tests('it does not go through the desk', DESK_MET),
    tests('every touch that begins ends', DESK_MET),
    tests('a hand that is lost lets go once', headset('goes into the room and out of it three times, and the flat page never notices'), engine('immersive/immersive.test.ts', 'stops a hand that only holds at the desk, and gives it back without going through when the controller is lost there')),
    tests('nobody is told of a touch without consent', engine('actions/bridge.test.ts', 'tells of touches only while the person shares them, and never asks otherwise')),
    tests('a simulation without numbers gives the arm back to the pose', engine('objects/compliance.test.ts', 'goes back to the pose when the simulation is lost at %i pictures a second, also after one that came late')),
  ] },
  { id: 'G10', title: 'Change clothes and shape, then the figure twenty times', checks: [
    tests('the clothes fit in every pose, at both ends of both sliders', engine('wardrobe/wardrobe.test.ts', 'keeps her own clothes below the others in every pose, with both sliders at %d')),
    tests('she always wears what she came in', engine('wardrobe/wardrobe.test.ts', 'never leave her without the jumper, tights and boots she always wears, not even between two pictures'), engine('wardrobe/wardrobe.test.ts', 'hide what lies below as a union, in whatever order they come and go')),
    tests('what is shared is freed once', engine('resources.test.ts', 'releases shared geometry, material and texture once across all scenes'), engine('wardrobe/wardrobe.test.ts', 'returns everything after 20 changes, also when they come all at once')),
    tests('after each of twenty figures the same is held as after the first', stage('holds as much after each of twenty changes of the figure as after the first, in a room with cloth, sound and somebody who acts')),
    tests('she smiles, blinks and speaks with a wrist pinned', engine('wardrobe/scenario.test.ts', 'goes on with a wrist pinned and her clothes changed in between, and nothing of it is left behind')),
  ] },
  { id: 'G11', title: 'Arrange the room, take it back, scrub a motion, be cut off while saving, and meet another tab', checks: [
    tests('an edit of the room can be taken back', page('furnishes her room, takes it back, and finds it again after a reload')),
    tests('a moment of a motion is the same however one gets there', page('makes a motion with three keys, scrubs it and plays it to its end'), engine('editing/clip-player.test.ts', 'shows the same at a step however it got there')),
    tests('a save that is cut off leaves the one before', engine('storage/store.test.ts', 'keeps the last save when it is stopped between staging and the swap'), engine('storage/store.test.ts', 'comes back with the last save when the page is closed between staging and the swap')),
    tests('nobody overwrites what another tab has saved', page('lets only one tab save, and keeps the work of the other one as a copy'), engine('storage/store.test.ts', 'never overwrites what somebody else has saved, and keeps the late work as a fork')),
    tests('a missing file leaves a world that works', engine('storage/store.test.ts', 'says so when a file is gone, or is not what it was'), page('offers the save before one that is damaged')),
    tests('a full disk leaves a world that works', page('says when the disk is full, offers a way out, and saves when there is room again')),
    tests('an old document that cannot be read leaves a world that works', engine('storage/store.test.ts', 'goes on with the open world when an older document cannot be brought up to date')),
  ] },
  { id: 'G12', title: 'Take a world to another browser and go on there', checks: [
    tests('files, seat, things, clothes and pose are the same', page('moves a world to a browser that has never seen it'), page('takes poses, motions and furniture along to another browser'), engine('storage/archive.test.ts', 'takes a whole world there and back'), engine('storage/store.test.ts', 'moves a world to a place that has never seen it')),
    tests('nothing of a conversation goes along', engine('storage/archive.test.ts', 'lets nothing of a conversation into an archive')),
    tests('what may not travel is named', engine('storage/store.test.ts', 'names a file that may not travel, and waits until somebody brings it')),
    tests('a motion whose time is over ends once', engine('documents/documents.test.ts', 'ends an activity once when its time has passed')),
  ] },
  { id: 'G13', title: 'A finger, keys and a headset; a lost picture, another size, out and in again', checks: [
    tests('everything by keys', e2e('embodiment-editors.spec.ts', '${panel}: everything can be reached with the Tab key, and is seen to have it'), engine('editing/pose-editing.test.ts', 'selects with the mouse, a finger, Tab and by name, and keeps the selection when the page is used')),
    tests('everything by finger', page('follows a finger that leads her hand'), page('keeps her and every control in reach ${name}'), e2e('embodiment-editors.spec.ts', '${panel}: nothing is too small for a finger, without a name, or wider than the screen')),
    tests('everything from inside a headset', headset('on the whole stage the hands carry a cup, arrange the room and play a motion, and nothing goes on for somebody who is away'), page('goes with the person into a headset, where her hand is taken by hand')),
    tests('three interruptions, one loop, nothing held, and the view of the person is theirs', stage('goes through three pauses, three hidden pages and three lost contexts with one loop, one hand and no lost time'), headset('goes into the room and out of it three times, and the flat page never notices')),
    tests('every size of a window', page('keeps the name, the modes and the state of the save apart in every window')),
    device('the same with fingers on glass', 'a phone'),
    device('the same with the controllers of a headset', 'a headset'),
  ] },
  { id: 'G14', title: 'How long each profile lasts', checks: [
    ...['low', 'standard', 'high'].map(profile => shownBy(`two minutes to warm up and fifteen to measure, in the profile ${profile}`, `bench-${profile}`)),
    tests('what goes first when it gets too much, and comes back last', engine('quality.test.ts', 'gives up shadows first on a %s, then a part of the simulation, and sharpness last'), engine('quality.test.ts', 'keeps every change of a run and the lowest step that lasted')),
    tests('what does without is named', engine('companion.test.ts', 'reads the figure from the rig'), app('diagnostics.test.ts', 'says what a step and a picture cost, what touches the figure, and with which profile')),
    device('the same for a quarter of an hour in the profile low', 'a phone'),
    device('the same for a quarter of an hour at the rate of the headset, with the misses of its compositor', 'a headset'),
  ] },
  { id: 'G15', title: 'Files and controllers that mean harm', checks: [
    tests('no way out of an archive', engine('storage/archive.test.ts', 'refuses %s', 19), engine('sidecars/sidecars.test.ts', 'never asks for %s', 9), node('tools/lint-avatar.test.mjs', 'a changed byte, a path that leads out, a link, a missing list, and points on no bone or on too many do not')),
    tests('nothing that fills the memory when it is unpacked', engine('storage/zip.test.ts', 'stops a bomb that says it is small'), engine('storage/zip.test.ts', 'refuses or reads rightly whatever byte is changed, and never runs on'), engine('storage/archive.test.ts', 'has room for 512 entries, 256 MiB packed and 512 MiB unpacked, and not for more')),
    tests('no picture that fills the memory', engine('sidecars/sidecars.test.ts', 'refuses a picture in %s that would fill the memory, before anything reads it')),
    tests('no file or reference that leads nowhere', engine('sidecars/sidecars.test.ts', 'refuses a file that was changed, and one that is not there'), engine('documents/documents.test.ts', 'names what leads nowhere: %s', 13)),
    tests('no unknown extension, and nothing from elsewhere', engine('model-file.test.ts', 'rejects unknown required extensions and missing compression decoders'), engine('model-file.test.ts', 'rejects referenced URI %s before loading')),
    tests('no key that comes twice', engine('documents/documents.test.ts', 'reads no JSON that says something twice, whatever the key is written like')),
    tests('no field that nobody knows or allows', refusals, engine('sidecars/sidecars.test.ts', '%s: reads the sample, and refuses another version, a field it does not know and one that is missing', 7)),
    tests('no page from elsewhere', ONLY_MINE, engine('actions/socket.test.ts', 'does not get in from another page, without the token, or with one that was used')),
    tests('no token twice', ONLY_MINE),
    tests('no flood', engine('actions/bridge.test.ts', 'takes 30 messages a second and hangs up on a flood')),
    tests('whoever is there lives on', page('refuses a broken figure and a broken world, and keeps what was there'), engine('actions/socket.test.ts', 'is hung up on, and she goes on living'), engine('storage/store.test.ts', 'keeps its worlds when an archive is refused')),
  ] },
];

const ALL = SCENARIOS.map(({ id }) => id);
/** The work items of the plan. Each has passed when its own checks and the golden paths that it is part of have. */
export const TASKS = [
  { id: 'M0-01', title: 'One workspace that runs', covers: [], checks: [
    shownBy('a fresh checkout installs, checks itself and draws', 'clean-checkout'),
    tests('pixels tell her from the background, and a stage can be closed and opened again', stage('shows her, moves her and lets her act once'), stage('leaves nothing behind when models change and when the stage closes')),
    tests('without WebGL the page says why', page('still has worlds, settings and numbers where nothing can be drawn'), stage('gives up with a reason when the graphics card stays away or goes again and again, and a new stage works')),
  ] },
  { id: 'M0-02', title: 'The contracts', covers: ['G07', 'G15'], checks: [
    tests('every example is taken, and everything wrong refused', contract, refusals),
    tests('a word less in a schema is noticed', contracts('contracts.test.ts', 'stop fitting when any list of words in a schema loses one')),
    tests('two cases of each that only who understands them can refuse', contracts('contracts.test.ts', 'has at least two cases that only who understands them can refuse', 16)),
    tests('no page reads a schema', contracts('contracts.test.ts', 'stay in the tests: nothing that runs in a page reads one')),
  ] },
  { id: 'M0-03', title: 'One clock, and packages that go together', covers: ['G04'], checks: [
    tests('600 steps in ten seconds on every screen', engine('companion.test.ts', 'takes 600 steps in ten seconds at %i Hz, also while she keeps still')),
    tests('a late picture catches up within bounds, and a pause not at all', engine('companion.test.ts', 'leaves out and counts what a picture comes too late for, and loses neither the rest nor the time'), engine('companion.test.ts', 'comes back from an hour that nobody drew with one step at most, and without what was asked for before')),
    tests('one loop', engine('actions/on-stage.test.ts', 'moves with the loop of its stage and starts none of its own'), engine('beat.test.ts', 'asks for each picture once however many are in it, and again after every interruption')),
    tests('one three.js, and things that fall', engine('boundary.test.ts', 'has one three.js, the same for the stage, its loaders and whoever installs the package'), engine('objects/room.test.ts', 'leaves what stands where it stands, and lets fall what has nothing below')),
    tests('the versions of the package are those that are installed and tested', node('proof/proof.test.mjs', 'the package asks for exactly the versions that the lockfile has')),
  ] },
  { id: 'M1-01', title: 'Two figures of our own', covers: ['G02', 'G15'], checks: [
    tests('scripts make them again, byte for byte', node('sample/make-figure.test.mjs', 'the files in this folder are the ones that the scripts make, byte for byte')),
    tests('each file is listed with who made it and what it allows', node('tools/ledger.test.mjs', 'every asset of the package, the app, the demo, the desktop program and the example is listed as it is, with its grant')),
    tests('both packages pass the check', node('tools/lint-avatar.test.mjs', 'a whole package passes, with what the figure does without'), engine('sidecars/sidecars.test.ts', 'opens the sample as it lies in the repository')),
  ] },
  { id: 'M1-02', title: 'A furnished room without a network', covers: ['G01', 'G02', 'G13'], checks: [
    tests('files of the app are kept, and a newer version waits for its turn', app('offline.test.ts', 'is ready once every file is there, and tries again by itself after one was missing'), app('offline.test.ts', 'goes on with the version it has while a newer one waits or cannot be fetched')),
    tests('a headset that is refused is told in words', engine('immersive/immersive.test.ts', 'says why it does not work, and changes nothing')),
  ] },
  { id: 'M1-03', title: 'She comes to life', covers: ['G02', 'G03'], checks: [
    tests('the right hand rises, and the other arm is left alone', engine('one-arm.test.ts', 'waves with the %s hand and leaves the other arm, hips and legs alone')),
    tests('eyes and head follow the person, and pictures add nothing up', engine('companion.test.ts', 'turns the head only part of the way and never lets the turn add up'), engine('companion.test.ts', 'begins the same life again from the same seed, and another one from another')),
  ] },
  { id: 'M1-04', title: 'She speaks, and can be interrupted', covers: ['G01', 'G03'], checks: [
    tests('hello, with a wave, words and a voice', page('greets aloud with a wave once sound is on, and in writing before'), engine('wardrobe/scenario.test.ts', 'says hello aloud with the recorded line, and with words to read while she is muted or nobody has recorded one')),
    tests('the spoken line and its cues lie together', node('peer/peer.test.mjs', 'the spoken line is heard where its cues say, and nowhere else')),
  ] },
  { id: 'M2-01', title: 'Poses by numbers', covers: ['G04'], checks: [
    tests('limits, straight arms and goals that cannot be reached', engine('reach/solver.test.ts', 'stretches, leans and stays standing when the goal is out of reach, and no bone grows'), engine('reach/solver.test.ts', 'never jumps while a goal goes through her shoulder, behind her back, over her head and out of reach'), engine('reach/solver.test.ts', 'never turns a joint further than it goes, wherever she is pulled')),
    tests('hands, head and hips at once', engine('reach/solver.test.ts', 'serves several goals at once: both hands, the hips and the head')),
  ] },
  { id: 'M2-02', title: 'Take hold, and touch', covers: ['G04', 'G09', 'G13'], checks: [
    tests('a forearm never goes into the desk', engine('objects/guard.test.ts', 'never goes into the desk, slides along it and comes back, led by %s (%s) at %i Hz')),
    tests('whoever wants to sees what the engine works with', world('draws what the engine works with while somebody asks for it, and says when she is stuck and lets her out')),
  ] },
  { id: 'M2-03', title: 'Keep and edit poses', covers: ['G05'], checks: [
    tests('feet planted, a hand posed, a name given, all of it taken back', page('poses a hand while both feet stay planted, and keeps the pose under a name')),
    tests('each part by numbers, and each alone again', app('editors/panels.test.tsx', 'places and pins a part by numbers, and takes each of it back alone')),
    tests('no pin below the ground', engine('reach/soles.test.ts', 'refuse a pin that is in the ground, and lift one that is hardly in it')),
  ] },
  { id: 'M3-01', title: 'Who may move what', covers: ['G06', 'G07'], checks: [
    tests('she speaks and waves at once, but one arm does one thing', engine('actions/scheduler.test.ts', 'lets her speak, look and wave at once, and refuses a second action of the same arm')),
    tests('the person takes an arm, stops everything, and time runs out', engine('actions/scheduler.test.ts', 'leaves an arm to the person who takes it, and everything else alone'), engine('actions/scheduler.test.ts', 'stops hard: everybody at once, and nothing more until the person resumes'), engine('actions/scheduler.test.ts', 'gives up at the deadline, and at once when the body knows that it cannot be')),
  ] },
  { id: 'M3-02', title: 'Walk, sit and stand', covers: ['G06'], checks: [
    tests('the same way on every screen', engine('world/travel.test.ts', 'takes %s to the same places in the same poses at 30, 60, 72 and 90 pictures a second')),
    tests('a safe end from everywhere, and another way when one is closed', engine('world/travel.test.ts', 'comes to a safe end from wherever it is interrupted'), engine('world/travel.test.ts', 'looks for another way once when something gets in between, and gives up the second time')),
  ] },
  { id: 'M3-03', title: 'A controller that can be exchanged', covers: ['G07', 'G15'], checks: [
    tests('a button and a program far away come to the same end', engine('actions/bridge.test.ts', 'makes no difference between a button in the page and a program far away')),
    tests('the person can take her back, and old sound goes nowhere', engine('actions/bridge.test.ts', 'lets the person take her back, ends what was under way, and refuses the rest as denied'), engine('actions/socket.test.ts', 'ends only the line when its sound has a hole, comes too fast, stops or belongs to an older one')),
    tests('a missing message and a full line', engine('actions/bridge.test.ts', 'waits while the line is full, answers many questions once, and hangs up rather than lose a result')),
  ] },
  { id: 'M3-04', title: 'A controller that hears what came of it', covers: ['G03', 'G06', 'G07'], checks: [
    tests('it does one thing after the other, and tries again what was blocked', node('peer/peer.test.mjs', 'does one thing after the other, tries again what was blocked, and uses nothing that was not offered'), engine('actions/socket.test.ts', 'speaks a streamed line to its end, tries again what was blocked, and hears what the person writes')),
    tests('it directs the app', page('is directed by a controller only as far as the person allows, and keeps its token nowhere')),
  ] },
  { id: 'M4-01', title: 'A cup', covers: ['G08', 'G09'], checks: [
    tests('wherever she is interrupted, the cup is in a hand or stands', engine('objects/carrier.test.ts', 'leaves the cup resting or in her hand whenever she is interrupted'), engine('objects/carrier.test.ts', 'keeps or sets down the cup whenever the placing is interrupted')),
    tests('a person may take the arm', engine('objects/carrier.test.ts', 'lets a person take the hand, with the cup in it'), engine('objects/carrier.test.ts', 'gives up when a person takes the hand on its way')),
  ] },
  { id: 'M4-02', title: 'An arm that gives way', covers: ['G04', 'G09'], checks: [
    tests('it follows, gives way and comes back, and leaves nothing behind', engine('objects/compliance.test.ts', 'follows the pose, gives way to a push and comes back'), engine('objects/compliance.test.ts', 'leaves nothing behind however often it is switched')),
    tests('what is meant and what is can be seen apart', engine('debug/debug.test.ts', 'draws the shapes, what an arm met on its way, and what is missing to where it shall be')),
  ] },
  { id: 'M4-03', title: 'How much of her may be simulated', covers: ['G04', 'G09', 'G14'], checks: [
    tests('both arms and more, compared with the same input', node('experiments/experiments.test.mjs', 'limbs: both arms keep every gate but time, and leave no joint behind')),
  ] },
  { id: 'M5-01', title: 'What a figure may bring along', covers: ['G02', 'G10', 'G15'], checks: [
    tests('each of the seven lists is read strictly', engine('sidecars/sidecars.test.ts', '%s: reads the sample, and refuses another version, a field it does not know and one that is missing', 7)),
    tests('clothes for somebody else are refused', engine('sidecars/sidecars.test.ts', 'refuses clothes that were made for somebody else, whatever they claim')),
    tests('clothes and motions are made again by scripts', node('sample/make-figure.test.mjs', 'the files in this folder are the ones that the scripts make, byte for byte')),
  ] },
  { id: 'M5-02', title: 'Clothes and shape', covers: ['G10'], checks: [
    tests('what does not fit changes nothing', engine('wardrobe/wardrobe.test.ts', 'because it does not fit her build changes nothing, and because she has left neither')),
    tests('springs within what their author allows, and back exactly', engine('wardrobe/wardrobe.test.ts', 'tunes within what the author allows, and goes back exactly')),
  ] },
  { id: 'M5-03', title: 'Cloth and what gives way, measured', covers: ['G09', 'G10', 'G14'], checks: [
    tests('springs, cloth and volume compared', node('experiments/experiments.test.mjs', 'the cloth of the installed Rapier follows its pins but does not come to rest on two rods, which is why ours ships'), node('experiments/experiments.test.mjs', 'soft parts: ours gives way to a finger and comes back within its cost, a spring does not give way')),
    tests('springs again when the solver fails', engine('physics/physics.test.ts', 'lets everything follow the bones once the solver fails')),
  ] },
  { id: 'M6-01', title: 'Saves that are whole or not there', covers: ['G11', 'G12'], checks: [
    tests('a full disk, and room again', engine('storage/store.test.ts', 'keeps the last save when the disk is full, and saves again when it is not')),
    tests('what a later version wrote is left alone', engine('storage/store.test.ts', 'leaves alone what a later version has written, and still hands it out')),
  ] },
  { id: 'M6-02', title: 'Rooms and motions', covers: ['G05', 'G11'], checks: [
    tests('nobody loses the seat they sit on', engine('documents/room-edits.test.ts', 'never takes away the seat she sits on')),
    tests('a motion is made and opened again', page('makes a motion with three keys, scrubs it and plays it to its end'), engine('editing/clip-player.test.ts', 'plays what scrubbing shows')),
  ] },
  { id: 'M6-03', title: 'Take a room along', covers: ['G12', 'G15'], checks: [
    tests('looked at before it is opened', page('moves a world to a browser that has never seen it')),
    tests('other programs can read it', engine('storage/zip.test.ts', 'packs so that other programs can read it, and the same way every time')),
  ] },
  { id: 'M7-01', title: 'In a window of its own', covers: ['G01', 'G13', 'G15'], checks: [
    tests('nothing is lost when that window closes', app('own-window.test.ts', 'saves what is new before the window closes, also what changes meanwhile')),
    tests('controls inside a headset are large enough', engine('immersive/panel.test.ts', 'gives every button of %i a place of its own that is large enough')),
    shownBy('it is packed for the desktop of this computer', 'desktop-build'),
    shownBy('that program is installed and used as a person does', 'desktop'),
    shownBy('the same in the other browsers', 'browsers'),
    device('on Windows and macOS', 'a computer with each of them'),
  ] },
  { id: 'M7-02', title: 'How long it lasts', covers: ['G10', 'G13', 'G14'], checks: [
    tests('WebGPU is tried beside it, and ships nowhere', node('experiments/experiments.test.mjs', 'nothing that ships draws with WebGPU or brings the experiments along')),
  ] },
  { id: 'M7-03', title: 'From nothing to something that can be handed out', covers: ALL, checks: [
    shownBy('everything from a fresh checkout', 'clean-checkout'),
    shownBy('a package, an app and a desktop program with their digests', 'release'),
  ] },
];
