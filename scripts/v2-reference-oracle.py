"""Development-only oracle: invoke unchanged original V2 algorithms, not its OS worker.

The owner/worker launch checks are intentionally outside this differential test.
Use CPython 3.12 with tokenizers==0.21.4. No production CLI code imports this file.
"""
import json
import hashlib
import base64
import os
from pathlib import Path
import shutil
import sys
import tempfile

request = json.load(sys.stdin)
root = Path(__file__).resolve().parents[1]
worker = root / 'worker/knowledge_v2_worker'
sys.path.insert(0, str(worker))
from tokenizers import Tokenizer

asset = root / 'src/context/v2/node/assets/tokenizer.json'
tokenizer = Tokenizer.from_file(str(asset))
tokenizer.no_padding()
tokenizer.no_truncation()

if request['mode'] == 'tokenizer':
    print(json.dumps([tokenizer.encode(text, add_special_tokens=False).ids for text in request['texts']]))
    raise SystemExit(0)

with tempfile.TemporaryDirectory(prefix='v2-reference-') as directory:
    os.chdir(directory)
    identity = request['identity']
    if request['mode'] == 'code':
        from code_profile import _CodeProfile
        profile = _CodeProfile.__new__(_CodeProfile)
        profile.identity = identity
        profile.config = {'git': shutil.which('git'), 'node': request['node'],
                          'typescript': str(root / 'node_modules/typescript')}
        profile.root = Path(request['projectRoot'])
        profile.repo_id = request['repository']
        profile.revision = identity['revision']
        profile.projection = None
        profile.build = hashlib.sha256((worker / 'historical/source-sha256.json').read_bytes()).hexdigest()
        profile.tokenizer = tokenizer
        profile.code = None
        profile.prepare('index')
        results = []
        for query in request['queries']:
            result = profile.retrieve(query)
            results.append({key: result[key] for key in ('retrieval', 'packed', 'packed_wire_tokens',
                            'deliveryText', 'deliveryTokens', 'deliverySummary') if key in result})
        output = {'fingerprint': profile.code.source.fingerprint,
                  'generation': profile.code.generation, 'compiler': profile.code.compiler,
                  'chunks': {key: vars(value) for key, value in profile.code.source.chunks.items()},
                  'results': results, 'graph': [profile.graph(query) for query in request.get('graphs', [])]}
        if request.get('exportArtifacts'):
            output['artifacts'] = {'code.json': base64.b64encode(Path('candidate.json').read_bytes()).decode()}
    else:
        sys.path.insert(0, str(worker / 'historical_text'))
        from text_profile import TextProfile
        from factory.text import AccessScope
        from factory.text.evidence.tokenizer import PinnedWordPiece
        profile = TextProfile.__new__(TextProfile)
        profile.identity = identity
        profile.config = {'git': shutil.which('git')}
        profile.root = Path(request['projectRoot'])
        profile.repo_id = request['repository']
        profile.revision = identity['revision']
        profile.scope = AccessScope('local-v2', identity['projectHash'], 'text-project-context', {profile.repo_id})
        profile.tokenizer = PinnedWordPiece(asset)
        profile.database = None
        profile.metadata = None
        initialized = profile.prepare('index')
        results = []
        for query in request['queries']:
            result = profile.retrieve(query)
            results.append({key: value for key, value in result.items() if not key.endswith('Ms')})
        output = {'metadata': profile.metadata, 'results': results,
                  'changes': initialized['changes'], 'reuse': initialized['reuse']}
        if request.get('exportArtifacts'):
            output['artifacts'] = {'text.sqlite3': base64.b64encode(Path('candidate.sqlite3').read_bytes()).decode(),
                                   'text.json': base64.b64encode(Path('candidate-text.json').read_bytes()).decode()}
    print(json.dumps(output, ensure_ascii=True))
