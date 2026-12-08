# Used only for the explicit owner-overlay status probe, never the default/disconnected gates.
($ENV.NOMNOMCAM_COPILOT_NOTEBOOK_ACCOUNTS // "") as $owner |
"/run/secrets/nomnomcam-copilot-token" as $target |
length == 1 and ($owner | test("^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$")) and
(.[0] | .Image == $id and .Config.User == "1000:1000" and
  .HostConfig.NetworkMode == "none" and ((.HostConfig.PortBindings // {}) | length) == 0 and
  .HostConfig.LogConfig.Type == "none" and .HostConfig.Privileged == false and .HostConfig.CapDrop == ["ALL"] and
  (.HostConfig.SecurityOpt | index("no-new-privileges:true")) != null and
  (.Mounts | length == 2 and
    any(.[]; .Type == "bind" and .Source == $data and .Destination == "/data" and .RW == true) and
    any(.[]; .Type == "bind" and .Source == $file and .Destination == $target and .RW == false)) and
  (.Config.Env | index("COPILOT_TELEMETRY_DISABLED=true")) != null and
  all(.Config.Env[]; . == "COPILOT_TELEMETRY_DISABLED=true" or
    (test("^(GH_|GITHUB_|COPILOT_|ACTIONS_|GIT_|SSH_|HTTPS?_PROXY=|ALL_PROXY=)"; "i") | not)) and
  ([.Config.Env[] | select(test("^NomNomCam__Copilot__"; "i"))] | sort) ==
    (["NomNomCam__Copilot__Enabled=false", "NomNomCam__Copilot__ClientId=",
      "NomNomCam__Copilot__Notebook__Mode=operator_personal",
      "NomNomCam__Copilot__Notebook__AccountIds=\($owner)",
      "NomNomCam__Copilot__Notebook__TokenFile=\($target)"] | sort))
