length == 2 and
any(.[]; .Type == "bind" and .Destination == "/data" and .Source == $data and .RW == true) and
any(.[]; .Type == "bind" and .Destination == "/run/nomnomcam/qa-smtp.crt" and .Source == $smtp and .RW == false)
