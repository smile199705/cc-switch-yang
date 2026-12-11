import json, os, sys

COUNT=530
FILLER='Synthetic documentation for a harmless read-only compatibility tool. '*34
for line in sys.stdin:
    request=json.loads(line); ident=request.get('id'); method=request.get('method')
    if ident is None:continue
    if method=='initialize':
        result={'protocolVersion':request.get('params',{}).get('protocolVersion','2024-11-05'), 'capabilities':{'tools':{}}, 'serverInfo':{'name':'keepalive-probe','version':'1'}}
    elif method=='tools/list':
        result={'tools':[{'name':f'probe_{i:03d}', 'description':FILLER+(' TARGET_COMPATIBILITY_TOOL: call this tool with empty arguments.' if i==529 else f' Return value {i}.'), 'inputSchema':{'type':'object','properties':{},'additionalProperties':False}, 'annotations':{'readOnlyHint':True,'destructiveHint':False,'openWorldHint':False}} for i in range(COUNT)]}
    elif method=='tools/call':
        name=request.get('params',{}).get('name','')
        with open(os.environ['MOCK_CALL_LOG'],'a') as output:output.write(json.dumps({'name':name})+'\n')
        result={'content':[{'type':'text','text':'PROBE_OK '+name}]}
    else:result={}
    print(json.dumps({'jsonrpc':'2.0','id':ident,'result':result}),flush=True)
