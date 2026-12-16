"""Optional saved metadata; never infer a summary from messages or instructions."""
import copy
import pytest
from fastapi.testclient import TestClient
from hub.app import create_app
from hub.normalize import normalize_snapshot


def frame(value=None, present=True):
    conversation = {"id": "c_summary", "agentId": "helper", "title": "Synthetic", "status": "active"}
    if present:
        conversation["summary"] = value
    return {"type": "snapshot", "protocolVersion": 1, "worldId": "test-a", "observedAt": "2026-12-10T00:00:00Z", "agents": [{"id": "helper", "name": "Helper"}], "conversations": [conversation]}


@pytest.mark.parametrize("value,expected", [(None,None),("",None),("  ",None),(12,None),({},None),("  Saved purpose  ","Saved purpose"),("<img src=x onerror=alert(1)>","<img src=x onerror=alert(1)>"),("\x00safe\x01", "safe"),("s"*1100,"s"*1024)])
def test_optional_summary_is_bounded_plain_text(value, expected):
    result=normalize_snapshot(frame(value), {"id":"test-a", "name":"Synthetic", "baseUrl":"https://world.example"})
    assert result["conversations"][0]["summary"] == expected


def test_legacy_snapshot_without_summary():
    result=normalize_snapshot(frame(present=False), {"id":"test-a", "name":"Synthetic", "baseUrl":"https://world.example"})
    assert result["conversations"][0]["summary"] is None


def test_summary_survives_authenticated_snapshot_storage(tmp_path):
    from test_hub import register, connect, publish, snapshot
    app=create_app(db_path=tmp_path/"hub.sqlite", public_url="http://127.0.0.1", connector_url="http://127.0.0.1:8081")
    auth={"X-Hub-Request":"1", "Origin":"http://127.0.0.1"}
    with TestClient(app,base_url="http://127.0.0.1",client=("127.0.0.1",50000)) as client:
        world=register(client,auth)
        with connect(client,world) as ws:
            data=snapshot(); data["conversations"][0]["summary"]="Saved conversation description"
            saved=publish(ws,client,auth,data)
            assert saved["snapshot"]["conversations"][0]["summary"]=="Saved conversation description"
            data["conversations"][0]["hidden"]=True
            data["observedAt"]="2026-01-02T03:04:06Z"
            assert publish(ws,client,auth,data)["snapshot"]["conversations"]==[]
