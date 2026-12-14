"""Native OpenCode question smoke: isolated server and local fake model; no S11 or paid calls."""
import json, os, sys, tempfile, subprocess, threading, time, socket
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.request import Request, urlopen
sys.path.insert(0, str(Path(__file__).resolve().parent))
from jev import quota_ui
from jev.artifacts import write_json, read_json
def main():
    from test_jev_quota_ui import QuotaUI
    form = None
    class Fake(BaseHTTPRequestHandler):
     def log_message(self,*a): pass
     def do_POST(self):
      data=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
      answered=any(m.get('role')=='tool' for m in data.get('messages',[]))
      if answered:
       delta={'content':'COOK_RESULT: stopped'}; finish='stop'
      else:
       delta={'tool_calls':[{'index':0,'id':'call_model_choice','type':'function','function':{'name':'question','arguments':json.dumps(form)}}]};finish='tool_calls'
      self.send_response(200); self.send_header('Content-Type','text/event-stream'); self.end_headers()
      for choice in [{'index':0,'delta':delta,'finish_reason':None},{'index':0,'delta':{},'finish_reason':finish}]:
       event={'id':'chatcmpl_fixture','object':'chat.completion.chunk','created':int(time.time()),'model':'fixture','choices':[choice]}
       self.wfile.write(('data: '+json.dumps(event)+'\n\n').encode())
      self.wfile.write(b'data: [DONE]\n\n');self.wfile.flush()
    server=ThreadingHTTPServer(('127.0.0.1',0),Fake)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    test=QuotaUI();test.setUp()
    try:
     with tempfile.TemporaryDirectory() as td:
      config={'model':'quota-fixture/fixture','provider':{'quota-fixture':{'npm':'@ai-sdk/openai-compatible','name':'Quota fixture','options':{'baseURL':f'http://127.0.0.1:{server.server_port}/v1','apiKey':'fixture-only'},'models':{'fixture':{'name':'Fixture','limit':{'context':32000,'output':4096}}}}},'permission':{'*':'deny','question':'allow'}}
      sock=socket.socket();sock.bind(('127.0.0.1',0));port=sock.getsockname()[1];sock.close()
      env={**os.environ,'XDG_CONFIG_HOME':td+'/config','XDG_DATA_HOME':td+'/data','XDG_CACHE_HOME':td+'/cache','OPENCODE_CONFIG_CONTENT':json.dumps(config),'OPENCODE_DISABLE_DEFAULT_PLUGINS':'true','OPENCODE_DISABLE_MODELS_FETCH':'true','OPENCODE_DISABLE_AUTOUPDATE':'true'}
      log=open(td+'/server.log','w+')
      proc=subprocess.Popen(['opencode','serve','--hostname','127.0.0.1','--port',str(port)],env=env,stdout=log,stderr=log)
      os.environ['COOK2_OC_SERVER_URL']=f'http://127.0.0.1:{port}'
      api=quota_ui.OpenCode(test.root)
      try:
       for _ in range(60):
        try: native=api('POST','/session',{'title':'isolated-quota-form-smoke'});break
        except Exception:time.sleep(.2)
       else:raise RuntimeError('fixture OpenCode server did not start')
       sid=native['id']
       write_json(test.controller.directory.parent/'runner'/'leader-native.json',{'target':'S9','session':{'sid':sid,'compat':{'provider':'quota-fixture','model':'fixture'}}})
       import router
       from jev.quota import candidates, selected
       state = test.controller.read()
       job = state['jobs'][test.job['job_id']]
       for index, route in enumerate(candidates(router.load(), state, job, 'brainstorm').values()):
        test.controller.store.event('fixture-exhausted:' + str(index), {
            'kind': 'model_availability', 'failure_class': 'quota', 'provider': route['provider'],
            'model': route['model'], 'backend': route['backend'], 'observed_at': time.time(),
            'expires_at': time.time() + 3600})
       proposal=test.controller.recommend_models(test.controller.read()['case']['id'])
       form=quota_ui.model_question(proposal)
       quota_ui.step(test.controller)
       for _ in range(100):
        pending=api('GET','/question')
        if pending: break
        time.sleep(.2)
       else:raise RuntimeError('native question did not appear')
       question=next(q for q in pending if q['sessionID']==sid)
       expected=json.loads(json.dumps(form['questions']))
       for q in expected:q.pop('custom',None)
       assert question['questions']==expected,question
       print('PASS: real OpenCode emitted the exact single-choice native form in the retained leader SID',flush=True)
       # Native reply endpoint simulates clicking one offered option; no chat message is sent.
       assert quota_ui.step(test.controller)['status'] == 'quota_model_choice'
       api('POST','/question/'+question['id']+'/reply',{'answers':[['codex_sol62']]})
       for _ in range(100):
        result=quota_ui.step(test.controller)
        if result and result['status']=='quota_model_selected':break
        time.sleep(.1)
       else:raise RuntimeError('native answer was not consumed')
       state=test.controller.read()
       assert state['case'] is None
       assert state['jobs'][test.job['job_id']]['model_selection']['profile']=='codex_sol62'
       assert selected(router.load(), test.controller.directory, test.job['job_id'], 'brainstorm')['backend'] == 'codex'
       observed = api('GET','/session/'+sid).get('permission',[])
       assert observed == native.get('permission',[]), ('native form changed the retained leader permissions', observed, native.get('permission',[]))
       print('PASS: native option reply resumed exactly the exhausted job with the selected Codex rescue model',flush=True)
      except Exception:
       # Fixture server contains no real API credentials.
       log.flush();log.seek(0);print(log.read()[-2500:]);raise
      finally:
       proc.kill();proc.wait(timeout=10);log.close()
    finally:
     server.shutdown();test.doCleanups()


if __name__ == "__main__":
    main()
