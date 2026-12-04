// [데모 패치] 접속이 끊긴 사용자의 접속 상태(커서, 이름 표시)를 바로 지운다.
// 원본 공동 편집 서버는 이 경로에서 연결별 목록이 비어 있어 약 30초 뒤 시간 초과로만 지운다.
//
// 원본 파일은 고치지 않는다. 서버가 켜질 때 이 파일을 먼저 읽게 한다.
//   NODE_OPTIONS=--require /app/collabo-demo-patch.js
// 원본(src/server.js)이 쓰는 y-websocket 의 setupWSConnection 하나를 감싸 끊김 처리를 더한다.
// 원본은 이 함수를 모듈을 읽는 순간 꺼내 쓰므로, 그보다 먼저 감싸 두어야 한다.
//
// NODE_OPTIONS 는 pm2 데몬 같은 다른 Node 프로세스에도 붙는다. 모듈을 못 찾으면 경고만 남기고
// 아무것도 하지 않아 그 프로세스들을 막지 않는다.
// 방(문서)은 지우지 않는다. 잠깐 끊긴 사용자가 돌아오도록 원본의 정리 유예를 그대로 둔다.
try {
    const { createRequire } = require('module');
    const UTILS_PATH = '/app/node_modules/y-websocket/bin/utils.cjs';
    const utils = require(UTILS_PATH);
    // utils.cjs 가 쓰는 것과 같은 y-protocols 를 쓰려고 그 파일 위치에서 찾는다.
    const awarenessProtocol = createRequire(UTILS_PATH)('y-protocols/awareness');
    const originalSetupWSConnection = utils.setupWSConnection;

    utils.setupWSConnection = function patchedSetupWSConnection(conn, req, options) {
        const result = originalSetupWSConnection.apply(this, arguments);

        const docName = (options && options.docName) || (req.url || '').slice(1).split('?')[0];
        const presenceDoc = utils.getYDoc(docName);
        const ownedClientIds = new Set();
        const trackOwnedClients = (changes, origin) => {
            if (origin !== conn) {
                return;
            }
            (changes.added || []).forEach((id) => ownedClientIds.add(id));
            (changes.updated || []).forEach((id) => ownedClientIds.add(id));
            (changes.removed || []).forEach((id) => ownedClientIds.delete(id));
        };
        presenceDoc.awareness.on('update', trackOwnedClients);
        conn.on('close', () => {
            presenceDoc.awareness.off('update', trackOwnedClients);
            if (ownedClientIds.size > 0) {
                awarenessProtocol.removeAwarenessStates(presenceDoc.awareness, Array.from(ownedClientIds), null);
            }
        });

        return result;
    };
    console.log('[collabo-demo-patch] setupWSConnection 에 끊김 처리를 붙였습니다.');
} catch (err) {
    console.warn(`[collabo-demo-patch] 패치를 건너뜁니다: ${err.message.split('\n')[0]}`);
}
