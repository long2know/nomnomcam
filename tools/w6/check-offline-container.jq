.[0] | .Image == $id and .Config.User == "1000:1000" and
  .HostConfig.NetworkMode == "none" and ((.HostConfig.PortBindings // {}) | length) == 0 and
  .HostConfig.LogConfig.Type == "none" and .HostConfig.Privileged == false and .HostConfig.CapDrop == ["ALL"] and
  (.HostConfig.SecurityOpt | index("no-new-privileges:true")) != null and
  (.Mounts | length == 1 and .[0].Type == "bind" and .[0].Source == $data and
    .[0].Destination == "/data" and .[0].RW == true) and
  (.Config.Env | index("COPILOT_TELEMETRY_DISABLED=true")) != null and
  all(.Config.Env[]; . == "COPILOT_TELEMETRY_DISABLED=true" or
    (test("^(GH_|GITHUB_|COPILOT_|ACTIONS_|GIT_|SSH_|HTTPS?_PROXY=|ALL_PROXY=|NomNomCam__Copilot__Notebook__)"; "i") | not))
