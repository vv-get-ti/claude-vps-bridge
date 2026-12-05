"""Claude stdio MCP -> authenticated existing duplex channel -> Windows MCP."""
import concurrent.futures
import json
import os
import socket
import sys
import threading
import uuid

# The installed duplex relay carries Windows errors as text, while newer bridges
# also preserve BROWSER_CONNECTION_EXPIRED. Both come from the missing-client
# check, before any tool call is written to MCP stdin.
EXPIRED = 'Browser connection expired; reconnect MCP before calling a tool. No call was replayed'
EXPIRED_CODE = 'BROWSER_CONNECTION_EXPIRED'
NAVIGATE = 'browser_navigate'
CLOSE = 'browser_close'


class ConnectionExpired(RuntimeError):
    pass


def forward(connection_id, frame=None, close=False):
    request = {'action': 'mcp', 'server': 'playwright', 'connectionId': connection_id}
    if close:
        request['close'] = True
    else:
        request['frame'] = frame
    payload = {'sessionId': os.environ['WINDOWS_BRIDGE_SESSION'], 'token': os.environ['WINDOWS_TOOL_TOKEN'], 'internal': True, 'request': request}
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.settimeout(108)
        sock.connect(os.environ['WINDOWS_TOOL_SOCKET'])
        sock.sendall((json.dumps(payload)+'\n').encode())
        chunks = []
        size = 0
        while True:
            chunk = sock.recv(65536)
            if not chunk:
                raise RuntimeError('MCP channel disconnected; no operation was replayed')
            chunks.append(chunk)
            size += len(chunk)
            if size > 48*1024*1024:
                raise RuntimeError('MCP result exceeds 48 MiB')
            if b'\n' in chunk:
                break
        data = b''.join(chunks)
    reply = json.loads(data.split(b'\n', 1)[0])
    if not reply.get('ok'):
        error = reply.get('error', {})
        message = error.get('message', 'MCP channel error')
        code = error.get('code')
        if code == EXPIRED_CODE or (code == 'TOOL_BRIDGE_FAILED' and message == EXPIRED):
            raise ConnectionExpired(message)
        raise RuntimeError(message)
    return reply['value']


def tool_text(frame, text, *, is_error=False):
    return {'jsonrpc': '2.0', 'id': frame['id'], 'result': {'content': [{'type': 'text', 'text': text}], 'isError': is_error}}


class BrowserConnection:
    def __init__(self):
        self.connection_id = str(uuid.uuid4())
        self.initialize = None
        self.protocol = None
        self.needs_navigation = False
        self.lock = threading.Lock()

    def close(self, connection_id=None):
        try:
            forward(connection_id or self.connection_id, close=True)
        except Exception:
            pass  # The Windows session owner also closes its browser connections.

    def reconnect(self, expired_id):
        # The caller holds the lock so concurrent stale requests share one handshake.
        if self.connection_id != expired_id:
            return
        if self.initialize is None:
            raise RuntimeError('Browser MCP was never initialized')
        new_id = str(uuid.uuid4())
        try:
            hello = forward(new_id, self.initialize)
            if hello.get('result', {}).get('protocolVersion') != self.protocol:
                raise RuntimeError('Browser MCP did not restore the negotiated protocol')
            forward(new_id, {'jsonrpc': '2.0', 'method': 'notifications/initialized'})
            catalog = forward(new_id, {'jsonrpc': '2.0', 'id': str(uuid.uuid4()), 'method': 'tools/list'})
            if not isinstance(catalog.get('result', {}).get('tools'), list):
                raise RuntimeError('Browser MCP could not restore its tool catalog')
        except Exception:
            self.close(new_id)
            raise
        self.connection_id = new_id
        self.needs_navigation = True

    def call(self, frame):
        method = frame.get('method')
        tool = (frame.get('params') or {}).get('name') if method == 'tools/call' else None
        with self.lock:
            connection_id = self.connection_id
            needs_navigation = self.needs_navigation
        if needs_navigation and method == 'tools/call' and tool != NAVIGATE:
            return self.closed_browser(frame, tool)
        try:
            reply = forward(connection_id, frame)
        except ConnectionExpired:
            if method == 'tools/call' and tool != NAVIGATE:
                with self.lock:
                    if self.connection_id == connection_id:
                        self.needs_navigation = True
                return self.closed_browser(frame, tool)
            if method not in ('tools/call', 'tools/list', 'ping'):
                raise
            with self.lock:
                self.reconnect(connection_id)
                connection_id = self.connection_id
            needs_navigation = True
            reply = forward(connection_id, frame)
        if method == 'initialize' and reply.get('result', {}).get('protocolVersion'):
            self.initialize = frame
            self.protocol = reply['result']['protocolVersion']
        if needs_navigation and tool == NAVIGATE and not reply.get('error') and not reply.get('result', {}).get('isError'):
            with self.lock:
                if self.connection_id == connection_id:
                    self.needs_navigation = False
            content = reply.get('result', {}).get('content')
            if isinstance(content, list):
                content.append({'type': 'text', 'text': 'Opened a fresh isolated Windows browser after the previous connection closed. Use the new page references.'})
        return reply

    @staticmethod
    def closed_browser(frame, tool):
        if tool == CLOSE:
            return tool_text(frame, 'The previous Windows browser connection is already closed.')
        return tool_text(frame, 'The previous Windows browser page is gone. Open its URL with browser_navigate, then get a fresh snapshot.', is_error=True)


def process(connection, frame, output_lock):
    try:
        reply = connection.call(frame)
    except Exception as error:
        reply = {'jsonrpc': '2.0', 'id': frame.get('id'), 'error': {'code': -32000, 'message': str(error)}}
    if 'id' in frame:
        with output_lock:
            print(json.dumps(reply, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    connection = BrowserConnection()
    output_lock = threading.Lock()
    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            for line in sys.stdin:
                frame = json.loads(line)
                if frame.get('method') in ('initialize', 'notifications/initialized'):
                    process(connection, frame, output_lock)
                else:
                    pool.submit(process, connection, frame, output_lock)
    finally:
        connection.close()
