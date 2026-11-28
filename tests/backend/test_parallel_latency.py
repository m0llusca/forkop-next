import json,os,pathlib,shutil,subprocess,tempfile,threading,time,unittest
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from urllib.parse import unquote, urlsplit
ROOT=pathlib.Path(__file__).resolve().parents[2];LIB=ROOT/'forkop/files/usr/lib'

class LatencyTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.active=0;self.maximum=0;self.bad=False;self.slow=False;self.lock=threading.Lock();owner=self
        self.tags = [f'node-{i}' for i in range(8)]
        self.requests = []
        self.delay = .12
        self.map_available = True
        class Handler(BaseHTTPRequestHandler):
            def log_message(self,*args):pass
            def do_GET(self):
                status = 200
                if self.path=='/proxies':
                    status = 200 if owner.map_available else 503
                    data={'proxies':{tag:{'type':'VLESS'} for tag in owner.tags}}
                else:
                    with owner.lock:
                        owner.active+=1;owner.maximum=max(owner.maximum,owner.active)
                        owner.requests.append(urlsplit(self.path).path)
                    try:time.sleep(1 if owner.slow else owner.delay)
                    finally:
                        with owner.lock:owner.active-=1
                    data={'message':'timeout'} if owner.bad and '/node-2/' in self.path else {'delay':12}
                body=json.dumps(data).encode();self.send_response(status);self.send_header('Content-Length',str(len(body)));self.end_headers()
                try:self.wfile.write(body)
                except (BrokenPipeError,ConnectionResetError):pass
        self.server=ThreadingHTTPServer(('127.0.0.1',0),Handler);threading.Thread(target=self.server.serve_forever,daemon=True).start()
        state=pathlib.Path(self.tmp.name)/'state';state.write_text('forkop.settings=settings\nforkop.settings.service_listen_address=127.0.0.1\n')
        self.env=dict(os.environ,FORKOP_LIB=str(LIB),FORKOP_UCI_STATE_FILE=str(state),SB_CLASH_API_CONTROLLER_PORT=str(self.server.server_port),TMP_SING_BOX_FOLDER=self.tmp.name)

    def tearDown(self):self.server.shutdown();self.server.server_close();self.tmp.cleanup()
    def run_check(self,timeout='5000',progress=None):
        args = ['ucode','-L',str(LIB),str(LIB/'diagnostics/runtime.uc'),'clash-api',
                'get_proxy_latencies',json.dumps(self.tags),timeout]
        if progress is not None:
            args.append(str(progress))
        return subprocess.run(args,env=self.env,text=True,capture_output=True,timeout=20)

    def job_state(self):
        actions = pathlib.Path(self.tmp.name) / 'latency-actions'
        actions.mkdir()
        self.env['FORKOP_UI_LATENCY_ACTION_DIR'] = str(actions)
        job = actions / 'fixture.json'
        job.write_text('{"kind":"latency","running":true}')
        return job

    def trace_ucode_calls(self):
        real = shutil.which('ucode', path=self.env['PATH'])
        self.assertIsNotNone(real)
        wrapper = pathlib.Path(self.tmp.name) / 'ucode'
        trace = pathlib.Path(self.tmp.name) / 'ucode.calls'
        wrapper.write_text('#!/bin/sh\nprintf "%s %s\\n" "$4" "$6" >> "$TRACE"\n'
                           'exec "$REAL_UCODE" "$@"\n')
        wrapper.chmod(0o755)
        self.env.update(TRACE=str(trace), REAL_UCODE=real,
                        PATH=self.tmp.name + ':' + self.env['PATH'])
        return trace
    def test_latency_checks_overlap_with_a_bounded_worker_count(self):
        r=self.run_check();self.assertEqual(r.returncode,0,r.stderr)
        self.assertEqual(json.loads(r.stdout)['count'],8)
        self.assertGreater(self.maximum,1,'latency checks still run serially')
        self.assertLessEqual(self.maximum,4,'router request concurrency exceeded 4')
    def test_json_error_response_is_a_failed_probe(self):
        self.bad=True;r=self.run_check()
        self.assertFalse(json.loads(r.stdout)['success'],'valid JSON is not proof of a successful delay measurement')
        self.assertNotEqual(r.returncode,0)
    def test_network_timeout_bounds_actual_request_not_only_api_parameter(self):
        self.slow=True;started=time.monotonic();job=self.job_state();r=self.run_check('100', job)
        self.assertLess(time.monotonic()-started,2.5,'curl request was not bounded')
        self.assertFalse(json.loads(r.stdout)['success'])
        self.assertEqual(json.loads(job.read_text())['progress'],
                         {'completed': 8, 'total': 8, 'failed': 8})

    def test_fast_batch_encodes_tags_in_process_and_coalesces_progress(self):
        self.tags = [f"Node {i}/?#&+'🧪" for i in range(64)]
        self.delay = 0
        job = self.job_state()
        trace = self.trace_ucode_calls()

        result = self.run_check('1000', job)

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {'success': True, 'count': 64, 'failed': False})
        self.assertCountEqual([unquote(path) for path in self.requests],
                              [f'/proxies/{tag}/delay' for tag in self.tags])
        calls = [line.split() for line in trace.read_text().splitlines()]
        self.assertFalse(any(call[0] == 'url-encode' for call in calls if call))
        reported = [int(call[1]) for call in calls if call and call[0] == 'latency-progress-state']
        self.assertEqual(reported[:2], [0, 1])
        self.assertEqual(reported[-1], 64)
        self.assertEqual(reported, sorted(set(reported)))
        self.assertLess(len(reported), len(self.tags) // 2)
        self.assertEqual(json.loads(job.read_text())['progress'],
                         {'completed': 64, 'total': 64, 'failed': 0})

    def test_missing_proxy_types_finishes_with_exact_failures(self):
        self.map_available = False
        job = self.job_state()

        result = self.run_check('1000', job)

        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(json.loads(result.stdout), {'success': False, 'count': 8, 'failed': True})
        self.assertEqual(self.requests, [])
        self.assertEqual(json.loads(job.read_text())['progress'],
                         {'completed': 8, 'total': 8, 'failed': 8})

if __name__=='__main__':unittest.main()
