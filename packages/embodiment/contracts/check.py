"""Reads the schemas, the examples and the cases with nothing but Python, and comes to its own verdicts.

It shares no code with the engine, so that an error in one of the two readers is seen. Without arguments it checks all
examples and cases. With --verdicts it reads a list of texts and says what it makes of each.
"""
import json
import math
import re
import struct
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
SESSION = 'sample-session'
FRAME_BYTES = 16 * 1024
INSTEAD = {}


class Twice(ValueError):
    """An object has a key twice."""


def pairs(items):
    found = dict(items)
    if len(found) != len(items):
        raise Twice('a key that comes twice')
    return found


def constant(word):
    raise ValueError(f'{word} is no JSON')


def parse(text):
    return json.loads(text, object_pairs_hook=pairs, parse_constant=constant)


def load(path):
    file = Path(INSTEAD.get(path, HERE / path))
    return parse(file.read_text(encoding='utf-8'))


# --- What the schemas say -------------------------------------------------------------------------------------------

def is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def is_whole(value):
    return is_number(value) and (isinstance(value, int) or value.is_integer())


TYPES = {
    'object': lambda value: isinstance(value, dict),
    'array': lambda value: isinstance(value, list),
    'string': lambda value: isinstance(value, str),
    'boolean': lambda value: isinstance(value, bool),
    'number': is_number,
    'integer': is_whole,
}


def same(one, other):
    """Python takes True for 1, and JSON does not."""
    if isinstance(one, bool) or isinstance(other, bool):
        return one is other
    if isinstance(one, list) and isinstance(other, list):
        return len(one) == len(other) and all(map(same, one, other))
    if isinstance(one, dict) and isinstance(other, dict):
        return one.keys() == other.keys() and all(same(value, other[key]) for key, value in one.items())
    return type(one) is type(other) and one == other or is_number(one) and is_number(other) and one == other


def matches(pattern, value):
    # Here $ would also match before a last line break.
    return re.search(re.sub(r'\$\Z', r'\\Z', pattern), value) is not None


def distinct(items):
    return not any(same(one, other) for at, one in enumerate(items) for other in items[:at])


class Schemas:
    def __init__(self):
        names = sorted(path.name for path in (HERE / 'schemas').glob('*.json'))
        self.files = {name: load(f'schemas/{name}') for name in names}

    def target(self, file, ref):
        other, _, pointer = ref.partition('#')
        if (other or file) not in self.files:
            raise KeyError(f'{ref} is not among the schemas')
        found = self.files[other or file]
        for key in pointer.split('/')[1:]:
            found = found[key]
        return other or file, found

    def fits(self, file, schema, value):
        """True when the value is right. A word that is not known here is an error, and never passed over."""
        if isinstance(schema, bool):
            return schema
        right = True
        for word, wanted in schema.items():
            rule = getattr(self, 'rule_' + word.strip('$'), None)
            if rule:
                right = rule(file, schema, wanted, value) and right
            elif word not in ('$schema', '$id', '$defs', 'title', 'description', 'then', 'else'):
                raise KeyError(f'{file}: {word} is not known')
        return right

    def rule_ref(self, file, _, wanted, value):
        return self.fits(*self.target(file, wanted), value)

    def rule_type(self, _file, _schema, wanted, value):
        return TYPES[wanted](value)

    def rule_const(self, _file, _schema, wanted, value):
        return same(wanted, value)

    def rule_enum(self, _file, _schema, wanted, value):
        return any(same(one, value) for one in wanted)

    def rule_not(self, file, _, wanted, value):
        return not self.fits(file, wanted, value)

    def rule_oneOf(self, file, _, wanted, value):
        return sum(self.fits(file, one, value) for one in wanted) == 1

    def rule_allOf(self, file, _, wanted, value):
        return all([self.fits(file, one, value) for one in wanted])

    def rule_if(self, file, schema, wanted, value):
        return self.fits(file, schema.get('then' if self.fits(file, wanted, value) else 'else', True), value)

    def rule_pattern(self, _file, _schema, wanted, value):
        return not isinstance(value, str) or matches(wanted, value)

    def rule_minLength(self, _file, _schema, wanted, value):
        return not isinstance(value, str) or len(value) >= wanted

    def rule_maxLength(self, _file, _schema, wanted, value):
        return not isinstance(value, str) or len(value) <= wanted

    def rule_minimum(self, _file, _schema, wanted, value):
        return not is_number(value) or value >= wanted

    def rule_maximum(self, _file, _schema, wanted, value):
        return not is_number(value) or value <= wanted

    def rule_minItems(self, _file, _schema, wanted, value):
        return not isinstance(value, list) or len(value) >= wanted

    def rule_maxItems(self, _file, _schema, wanted, value):
        return not isinstance(value, list) or len(value) <= wanted

    def rule_uniqueItems(self, _file, _schema, wanted, value):
        return not isinstance(value, list) or not wanted or distinct(value)

    def rule_prefixItems(self, file, _, wanted, value):
        return not isinstance(value, list) or all([self.fits(file, one, item) for one, item in zip(wanted, value)])

    def rule_items(self, file, schema, wanted, value):
        rest = value[len(schema.get('prefixItems', ())):] if isinstance(value, list) else []
        return all([self.fits(file, wanted, item) for item in rest])

    def rule_required(self, _file, _schema, wanted, value):
        return not isinstance(value, dict) or all(key in value for key in wanted)

    def rule_maxProperties(self, _file, _schema, wanted, value):
        return not isinstance(value, dict) or len(value) <= wanted

    def rule_propertyNames(self, file, _, wanted, value):
        return not isinstance(value, dict) or all([self.fits(file, wanted, key) for key in value])

    def rule_properties(self, file, _, wanted, value):
        return not isinstance(value, dict) or all([self.fits(file, one, value[key]) for key, one in wanted.items() if key in value])

    def rule_additionalProperties(self, file, schema, wanted, value):
        if not isinstance(value, dict):
            return True
        return all([self.fits(file, wanted, one) for key, one in value.items() if key not in schema.get('properties', {})])


# --- What they cannot say ---------------------------------------------------------------------------------------------
# Each rule answers with its name when it is broken, or with None. It may rely on the schema.

def turned(*turns):
    return None if all(abs(math.hypot(*turn) - 1) <= 1e-4 for turn in turns) else 'a turn has the length 1'


def once(what, keys):
    keys = list(keys)
    return None if len(set(keys)) == len(keys) else f'{what} come once'


def first(*broken):
    return next((one for one in broken if one), None)


def scene(value):
    things = value['objects']
    anchors = [anchor for thing in things for anchor in thing['anchors']]

    def reachable(thing):
        kinds = [anchor['kind'] for anchor in thing['anchors']]
        return kinds.count('seat') == 0 or kinds.count('seat') == 1 and kinds.count('approach') == 1

    return first(
        turned(value['spawn']['q'], *(thing['world']['q'] for thing in things), *(anchor['local']['q'] for anchor in anchors)),
        once('things and anchors', [one['id'] for one in things + anchors]),
        None if len(anchors) <= 127 else 'a room has at most 127 anchors',
        None if all(thing['shape'] != 'cylinder' or abs(thing['size'][0] - thing['size'][2]) <= 1e-6 for thing in things) else 'a cylinder is round',
        None if all(map(reachable, things)) else 'a seat has one way to it',
    )


def pose(value):
    far = 10 * value['height']
    pins = value['pins']
    near = math.hypot(*value['hips']) <= far and all(math.hypot(*pin['at']) <= (50 if 'frame' in pin else far) for pin in pins)
    return first(
        turned(*value['bones'].values(), *(pin['turn'] for pin in pins if 'turn' in pin)),
        once('pins of a part', [pin['effector'] for pin in pins]),
        None if near else 'nothing of a pose is out of reach',
    )


def clip(value):
    ticks = [key['tick'] for key in value['keys']]
    return first(
        None if ticks[0] == 0 else 'the first key is at 0',
        None if all(one < other for one, other in zip(ticks, ticks[1:])) else 'keys follow each other',
        None if ticks[-1] <= value['duration'] else 'no key comes after the end',
        first(*(once('expressions of a key', [one['id'] for one in key['expressions']]) for key in value['keys'])),
    )


def snapshot(value):
    return first(
        turned(value['root']['q'], *(prop['world']['q'] for prop in value['props'])),
        once('things that were moved', [prop['id'] for prop in value['props']]),
    )


def transfer(value):
    documents, files = value['documents'], value['files']
    kinds = [one['kind'] for one in documents]
    sizes, missing = {}, {}
    for file in files:
        sizes.setdefault(file['sha256'], set()).add(file['bytes'])
        missing.setdefault(file['sha256'], set()).add('missing' in file)
    return first(
        None if kinds.count('avatar') == 1 and kinds.count('scene') == 1 else 'a world has one avatar and one room',
        once('documents', [(one['kind'], one['id']) for one in documents]),
        once('files of an owner', [(one['ownerKind'], one['ownerId'], one['path'].lower()) for one in files]),
        None if all(len(one) == 1 for one in sizes.values()) else 'the same bytes have one length',
        None if all(len(one) == 1 for one in missing.values()) else 'the same bytes are here or missing',
    )


def avatar(value):
    paths = {file['path'] for file in value['files']}
    wanted = {value['model'], *value.get('extensions', {}).values()}
    return first(
        once('files', [file['path'].lower() for file in value['files']]),
        None if wanted <= paths else 'whatever is named is listed',
    )


def body(value):
    boxes = [box for region in value['regions'] for box in region.get('within', [])]
    return first(
        turned(*(one['local']['q'] for one in value['attachments'])),
        *(once(f'ids of {key}', [one['id'] for one in value[key]]) for key in ('attachments', 'joints', 'regions', 'shapes')),
        None if all(low < high for box in boxes for low, high in zip(box['from'], box['to'])) else 'a box has something in it',
        None if all(one['min'] < one['max'] for one in value['shapes']) else 'a slider has a way to go',
    )


def outfits(value):
    return first(
        once('garments', [one['id'] for one in value['garments']]),
        once('presets', [one['id'] for one in value['presets']]),
    )


def senses(value):
    places = value['anchors'] + value['regions']
    return first(
        turned(*(one['local']['q'] for one in places)),
        *(once(f'ids of {key}', [one['id'] for one in value[key]]) for key in ('anchors', 'regions')),
    )


def blank(text):
    # The spaces of ECMAScript, which are not quite those of Python.
    return not text.strip('\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff')


def frame(value, place):
    if value['seq'] != place['seq']:
        return 'messages are counted'
    return None if value['session'] == place['session'] else 'a message belongs to the session'


def to_runtime(value, place):
    message = value['body']
    if value['kind'] == 'command' and message['action'] == 'say' and blank(message['text']):
        return 'a line has words'
    if value['kind'] == 'audio':
        letters = message['pcm']
        size = len(letters) // 4 * 3 - letters.count('=')
        begin, cues = message['offset'], message['cues']
        end = begin + size // 2
        broken = first(
            None if size % 2 == 0 and size <= 4800 else 'sound comes in whole samples',
            None if end <= 1_440_000 else 'a line lasts up to a minute',
            None if all(begin <= cue['at'] < end for cue in cues) else 'a cue lies in its piece',
            None if all(one['at'] <= other['at'] for one, other in zip(cues, cues[1:])) else 'cues are in order',
            once('cues', [(cue['at'], cue['vowel']) for cue in cues]),
        )
        if broken:
            return broken
    return frame(value, place)


def from_runtime(value, place):
    kind, message = value['kind'], value['body']
    if (kind == 'hello') != (place['seq'] == 1):
        return 'hello is the first message, and no other'
    if kind == 'input' and blank(message['text']):
        return 'a line has words'
    state = message if kind == 'state' else message['state'] if kind == 'ready' else None
    return first(
        once('anchors', [one['id'] for one in state['anchors']]) if state else None,
        once('gestures', [one['name'] for one in message['capabilities']['gestures']]) if kind == 'ready' else None,
        frame(value, {**place, 'session': value['session']} if kind == 'hello' else place),
    )


MEANING = {
    'scene': scene, 'pose': pose, 'clip': clip, 'snapshot': snapshot, 'transfer': transfer, 'avatar': avatar, 'look': lambda _: None,
    'sidecar-body': body, 'sidecar-physics': lambda value: once('chains', [one['id'] for one in value['chains']]), 'sidecar-expressions': lambda _: None,
    'sidecar-outfits': outfits, 'sidecar-animations': lambda value: once('motions', [one['id'] for one in value['clips']]), 'sidecar-behavior': lambda _: None,
    'sidecar-senses': senses,
}
MESSAGES = {'to-runtime': to_runtime, 'from-runtime': from_runtime}


def verdict(schemas, contract, text, place):
    """Whether the schema takes this text, and which rule it breaks if it does."""
    try:
        value = parse(text)
    except ValueError as error:
        return False, f'this is no JSON that means one thing: {error}'
    if contract in MESSAGES and len(text.encode('utf-8', 'surrogatepass')) > FRAME_BYTES:
        return True, 'a message has at most 16,384 bytes'
    file = f'{contract}.schema.json'
    if not schemas.fits(file, schemas.files[file], value):
        return False, None
    return True, MESSAGES[contract](value, place) if contract in MESSAGES else MEANING[contract](value)


# --- Files that belong together -----------------------------------------------------------------------------------------

def names_in(path):
    """What a VRM 1.0 file or a GLB has names for, out of its description alone."""
    data = path.read_bytes()
    model = json.loads(data[20:20 + struct.unpack_from('<I', data, 12)[0]])
    nodes, extensions = model['nodes'], model.get('extensions', {})
    faces = extensions.get('VRMC_vrm', {}).get('expressions', {})
    return {
        'bones': set(extensions.get('VRMC_vrm', {}).get('humanoid', {}).get('humanBones', {})),
        'nodes': {node.get('name') for node in nodes},
        'materials': {one['name'] for one in model['materials']},
        'morphs': {name for mesh in model['meshes'] for name in mesh.get('extras', {}).get('targetNames', [])},
        'expressions': {name for group in faces.values() for name, face in group.items() if any(key.endswith('Binds') and face[key] for key in face)},
        'springs': {nodes[joint['node']]['name'] for spring in extensions.get('VRMC_springBone', {}).get('springs', []) for joint in spring['joints']},
    }


def package(contract, value):
    """What is wrong with the package of the sample figure when it has this file, as far as names can tell."""
    sample = HERE / '../sample'
    manifest = value if contract == 'avatar' else load('../sample/avatar.json')
    sides = {}
    for role, path in manifest.get('extensions', {}).items():
        sides[role] = value if contract == f'sidecar-{role}' else load(f'../sample/{path}')
        if sides[role].get('schema') != f'psfn.sidecar.{role}/1':
            return f'{path} is about {role}'
    files, model = {file['path'] for file in manifest['files']}, names_in(sample / manifest['model'])
    sliders = {one['id']: one for one in sides['body']['shapes']}
    garments = {one['id']: one for one in sides['outfits']['garments']}
    clips, actions = sides['animations']['clips'], sides['behavior']

    def known(what, wanted, there):
        lost = set(wanted) - set(there)
        return f'there is no {what} {sorted(lost)[0]}' if lost else None

    def worn(look):
        slots = [garments[one]['slot'] for one in look['garments'] if one in garments]
        ranges = [sliders, *(garments[one]['shapes'] for one in look['garments'] if one in garments)]
        reached = all(name in there and there[name]['min'] <= at <= there[name]['max'] for name, at in look['shape'].items() if at != 0 for there in ranges)
        return first(
            known('garment', look['garments'], garments), known('slider', look['shape'], sliders),
            once('slots', slots), None if reached else 'a garment follows every slider that is moved',
        )

    if contract == 'look':
        return first(None if value['rigId'] == manifest['rigId'] else 'a look is for one rig', known('chain', value['springs'], [one['id'] for one in sides['physics']['chains']]), worn(value))

    def fits_her(garment):
        made = names_in(sample / garment['path'])
        return first(
            None if manifest['rigId'] in garment['rigs'] else 'a garment is made for her rig',
            known('region', garment['covers'], [one['id'] for one in sides['body']['regions']]), known('slider', garment['shapes'], sliders),
            known('material', garment['materials'], made['materials']), known('role for the material', made['materials'], garment['materials']),
            known('shape key', [one['morph'] for one in garment['shapes'].values() if 'morph' in one], made['morphs']),
        )

    faces, feelings = sides['expressions'], [one.get('gesture') for one in clips]
    return first(
        known('material', [*sides['body']['materials'], *(one['material'] for one in sides['body']['regions'])], model['materials']),
        known('role for the material', model['materials'], sides['body']['materials']),
        known('bone', [one['bone'] for one in sides['body']['attachments'] + sides['senses']['anchors'] + sides['senses']['regions']], model['bones']),
        known('node', [one['node'] for one in sides['body']['joints']], model['nodes']),
        known('shape key', [one['morph'] for one in sides['body']['shapes']], model['morphs']),
        known('swinging joint', [root for chain in sides['physics']['chains'] for root in chain['roots']], model['springs']),
        known('expression', [*faces['aliases'].values(), *(name for mix in faces['vowels'].values() for name in mix)], model['expressions']),
        known('file', [*(one['path'] for one in clips), *(one['path'] for one in garments.values())], files),
        known('motion', actions['idle'], [one['id'] for one in clips]), known('motion for the gesture', actions['gestures'], feelings),
        *map(fits_her, garments.values()), *map(worn, sides['outfits']['presets']),
    )


def world(contract, value):
    """What leads nowhere in the example world when it has this document."""
    listed = load('examples/world.json')

    def read(kind, name):
        return value if kind == contract else load(f'examples/{name}')

    now, place = read('snapshot', listed['snapshot']), read('scene', listed['scene'])
    figure, clips = read('avatar', listed['avatar']), [read('clip', name) for name in listed['clips']]
    anchors = {one['id']: one['kind'] for thing in place['objects'] for one in thing['anchors']}
    light = {thing['id'] for thing in place['objects'] if thing['mass'] > 0}
    activity = now.get('activity')
    return first(
        None if now['avatar'] == figure['id'] and now['scene'] == place['id'] else 'a snapshot is of this avatar and this room',
        None if 'seat' not in now or anchors.get(now['seat']) == 'seat' else 'she sits on a seat',
        None if 'pose' not in now or now['pose'] in listed['poses'] else 'the pose she holds is there',
        None if all(prop['id'] in light for prop in now['props']) else 'only what has weight is moved',
        None if not activity or 'of' in activity or activity['clip'] in {one['id'] for one in clips} else 'what she does is there',
        None if all(key['pose'] in listed['poses'] for one in clips for key in one['keys']) else 'every pose of a motion is there',
        None if all(key.get('focus', 'viewer') in {'viewer', *anchors} for one in clips for key in one['keys']) else 'what she looks at is there',
    )


# --- The examples and the cases -------------------------------------------------------------------------------------------

def patch(value, steps):
    value = json.loads(json.dumps(value))
    for step in steps:
        *keys, last = [key.replace('~1', '/').replace('~0', '~') for key in step['path'].split('/')[1:]]
        parent = value
        for key in keys:
            parent = parent[int(key) if isinstance(parent, list) else key]
        if isinstance(parent, dict):
            if step['op'] == 'remove':
                del parent[last]
            else:
                parent[last] = step['value']
        elif step['op'] == 'add':
            parent.insert(len(parent) if last == '-' else int(last), step['value'])
        elif step['op'] == 'remove':
            del parent[int(last)]
        else:
            parent[int(last)] = step['value']
    return value


def check(schemas):
    wrong, counts = [], [0, 0]
    for path in sorted((HERE / 'cases').glob('*.json')):
        contract, cases = path.stem, load(f'cases/{path.name}')
        examples = []
        for name in cases['examples']:
            value = load(name)
            for at, one in enumerate(value if isinstance(value, list) else [value]):
                place = {'session': SESSION, 'seq': at + 1}
                examples.append((one, place))
                counts[0] += 1
                right, broken = verdict(schemas, contract, json.dumps(one), place)
                if not right or broken:
                    wrong.append(f'{name}: example {at} is refused ({broken or "schema"})')
        for case in cases['refused']:
            counts[1] += 1
            value, place = examples[case.get('base', 0)]
            value = patch(value, case.get('patch', []))
            right, broken = verdict(schemas, contract, case.get('text', json.dumps(value)) + ' ' * case.get('pad', 0), place)
            if case['by'] == 'schema':
                refused = not right
            elif case['by'] == 'text':
                refused = broken is not None
            elif 'within' in case:
                refused = right and not broken and (package if case['within'] == 'package' else world)(contract, value) is not None
            else:
                refused = right and broken is not None
            if not refused:
                wrong.append(f'{contract}: "{case["name"]}" is not refused by its {case["by"]}')
    for contract, value in [('look', load('examples/look.json')), ('avatar', load('../sample/avatar.json'))]:
        broken = package(contract, value)
        if broken:
            wrong.append(f'the sample, {contract}: {broken}')
    if world(None, None):
        wrong.append(f'the example world: {world(None, None)}')
    return wrong, counts


def main(arguments):
    if arguments[:1] == ['--instead']:
        INSTEAD[arguments[1]] = arguments[2]
    try:
        schemas = Schemas()
        if arguments == ['--verdicts']:
            asked = json.load(sys.stdin)
            answers = [verdict(schemas, one['contract'], one['text'], one['place']) for one in asked]
            print(json.dumps([{'schema': right, 'meaning': broken} for right, broken in answers]))
            return 0
        wrong, (examples, cases) = check(schemas)
    except (KeyError, ValueError) as error:
        wrong, examples, cases = [str(error)], 0, 0
    if wrong:
        print('\n'.join(wrong))
        return 1
    print(f'{examples} examples and {cases} cases are as they should be.')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
